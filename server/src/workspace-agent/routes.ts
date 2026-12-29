import { listPrs, parsePrFilter } from './repo-prs.ts';
import express, { type Request, type Response } from 'express';
import { onKeyChange } from '../secrets/registry.ts';
import { OUTCOME_DECISION_KINDS } from '@shephrd/shared';
import type { PlanStatus, AttentionMergeError, AttentionPrStatus, AttentionSnoozeResult, ChannelContent, OutcomeDecisionKind, ServerEvent } from '@shephrd/shared';
import { SUPERVISOR_ID } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { PromptParser } from '../prompts/parse.ts';
import { isProdHostCli, pendingPrompts } from '../prompts/pending.ts';
import { getTracker, type TranscriptTracker } from '../transcripts/claude.ts';
import { livePulse } from './live-pulse.ts';
import { getEveTracker, pruneEveTrackers, type EveTracker } from '../transcripts/eve.ts';
import { eveRuntime, readEveSession } from '../eve/runtime.ts';
import { pageOf, pageQuery } from '../transcripts/page.ts';
import { withAcks } from '../transcripts/ack.ts';
import { stripSupervisorTag } from '../transcripts/notice.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { acknowledgeIdeaReport, liveIdeaPipeline, resolveIdeaJob } from '../ideas/job-caller.ts';
import { WorkspaceAgents } from './agent.ts';
import { OrchestratorModelError, orchestratorModelStatus, parseOrchestratorModel, updateOrchestratorModel } from './model.ts';
import { applyOrchestratorHarness, followPrimaryHarness, parseOrchestratorHarness, previewOrchestratorHarness } from './orchestrator-harness.ts';
import { listOrchestratorModels, orchestratorHarnessView } from './orchestrator-models.ts';
import { revertToPrevious } from './last-good.ts';
import { agentConfigReport, configTarget, readAutoMoveSessions, writeAutoMoveSessions } from './agent-config.ts';
import { preflightOrchestratorConfig } from './config-preflight.ts';
import { phoneSettingsRouter } from '../phone-settings.ts';
import { agentGone } from '../cloud/agent-live.ts';
import { cloudAgentGone } from '../cloud/session.ts';
import { instabox } from '../cloud/service.ts';
import { onHarnessSettingsChange } from '../settings.ts';
import { MigrationQueue } from './migration-queue.ts';
import { migrationHarness, migrationsFor } from './migration.ts';
import { setAgentApprover } from '../composio/routes.ts';
import { composio } from '../composio/service.ts';
import { Attention, MergeError, onPrMerged, prInfo, prMerged } from './attention.ts';
import { PrReview, prReviewRouter } from './pr-review.ts';
import { PrActionError, PrActions, prActionsRouter } from './pr-actions.ts';
import { allCtaPrefs } from './pr-ctas.ts';
import { PrSweep } from './pr-sweep.ts';
import { checkRuns } from './actions-infra.ts';
import { PrGithub } from '../github/pr-detail.ts';
import { messageLead } from '../http/session-chat.ts';
import { deliverWhenReady } from '../herdr/client.ts';
import { buildWorkspaceTodos } from './workspace-todos.ts';
import { listPlans, registerPlan } from './plan-registry.ts';
import { serveSummary, trackIdeaCards } from './summary.ts';
import { listRequests, memoriesOf, newRequest, recallAsync, remember, requestForSession, saveRequest } from './ledger.ts';
import { learnOutcome, learnPlaybookChange } from '../memory/learn.ts';
import { startConsolidation } from '../memory/consolidate.ts';
import { memoryRouter } from '../memory/routes.ts';
import { onPlaybookChange } from '../playbook/store.ts';
import { OutcomeError, applyDelivery, outcomeOf, readDelivery } from './outcomes.ts';
import { agentDeliveredText, findReport } from './read-report.ts';
import { getArtifact } from '../artifacts/store.ts';
import { setCommentDelivery } from '../public-host/delivery.ts';
import { publishAndAnnounce, publisherFor } from '../artifacts/routes.ts';
import { artifactDecisionRouter } from '../artifacts/decision.ts';
import { ArtifactSuggestions, SUGGEST_MODEL, artifactActionRouter } from '../artifacts/actions.ts';
import { promptPane } from '../cloud/prompt.ts';
import { askHaiku } from './cheap-model.ts';
import { wireReports } from './reports.ts';
import { FeedbackError, feedbackReportText, readFeedbackBody, submitFeedback } from './feedback.ts';
import { mediaWarning } from './visual-proof.ts';
import { deliveryTap, reportTap } from '../prodwatch/pipeline.ts';
import { isButtonPick, parseCardReply, relayTypedReply, tellSupervisor } from './card-reply.ts';
import { applySupersedes, openCardFacts, openCardSummaries, readExplicit, recordAnswer, recordDecision, replyToDecision, resolveCard, ResolveCardError } from './chat-ask.ts';
import { dedupeResult, planCard, prKeys } from './card-dedupe.ts';
import { decorate, watchDecisions } from './chat-decisions.ts';
import { mergeMedia, readMedia } from '../media/media.ts';
import { ChipError, hasChips, withCanvasChips } from '../canvases/chips.ts';
import { UploadError, attachmentPaths, withAttachments } from '../uploads/uploads.ts';
import { withReply } from '../transcripts/reply.ts';
import { listClosed, reopenSession } from './archive.ts';
import { STATE_ROWS, agentSessionRows } from './session-tracker.ts';
import { recordMergedPr } from '../store/merged-prs.ts';
import { loadGuard } from '../system/live.ts';
import { archiveItem, unarchiveItem } from '../store/list-items.ts';
import { getTodos, unfinishedMessage } from '../store/session-todos.ts';
import { closeFromApp, closePreview, readAgentText, sendToSession } from './sessions.ts';
import { Activity, isTestCommand } from './activity.ts';
import { recordHook } from '../telemetry/record.ts';
import { Routines, addRoutine, cancelRoutine, getRoutine, listRoutines } from './routines.ts';
import { schedulerRunsRouter } from './scheduler-runs-routes.ts';
import { addReminderFromTool, cancelForTool, compactReminder, listForTool, snoozeForTool } from './reminder-tools.ts';
import { addReminder, cancelReminder, getReminder, isBadRequest, listReminders, scheduledItems, setBuiltinHandler, snoozeReminder, updateReminder } from './reminders.ts';
import { classifyWithHaiku, gatherFacts, runHealthCheck } from './health.ts';
import { prInScope, workspaceRepos } from './scope.ts';
import { markActed } from './phase.ts';
import { Calls } from '../calls/calls.ts';
import { callsRouter } from '../calls/routes.ts';
import { openaiKey, openaiProvider } from '../calls/openai.ts';
import { Standups, byPriority, projectFacts, summarizeWithHaiku, workspaceAgentActive, workspaceAgentFacts, workspaceRequests } from './standups.ts';
import { claimClientId, claimedAt, clientIdOf, releaseClientId } from '../http/client-ids.ts';
import { logSendFailure } from '../devlog/request-log.ts';
import { idleSources } from '../update/auto-live.ts';

/**
 * Routes for the headless Workspace agent, the ledger, local recall and the "Needs you" feed (docs/API.md), plus the
 * Session-side MCP routes `report_to_workspace` and `recall`. Creates the one `WorkspaceAgents` manager, hooks its state
 * into `Fleet`, wires Session reports, and polls each agent's transcript so its chat streams to the app as `messages`
 * events under the pseudo pane id `agent:<workspaceId>`.
 */

/** The first turn of an auto-started Workspace agent: get oriented, cheaply. `distilMessage` skips it by its first sentence. */
export const KICKOFF =
  'This Workspace was just opened in herdr. Get oriented: skim README / CLAUDE.md / docs and `git log --oneline -15`, call `list_sessions`, then reply in at most 4 lines with what this repo is and what is in flight. Do not start any work.';

export const agentPane = (workspaceId: string) => `agent:${workspaceId}`;

/**
 * The id a Needs-you feed (`GET /workspaces/:id/attention`, `/snoozed`, `/cleared`, `/recovering`) is read for: a
 * Workspace's, or the Supervisor's (a pseudo-workspace in no Workspace list, with its own cards and no PRs or Sessions
 * behind them). Null for anything else.
 */
export function attentionFeedId(fleet: Pick<Fleet, 'state'>, id: string): string | null {
  if (id === SUPERVISOR_ID) return SUPERVISOR_ID;
  return fleet.state.workspaces.some((w) => w.id === id) ? id : null;
}

export function workspaceAgentRouter(fleet: Fleet, prompts: PromptParser) {
  const r = express.Router();
  const emit = (ev: ServerEvent) => fleet.emit('event', ev);
  const agents = new WorkspaceAgents(fleet, emit);
  idleSources.agents = agents;
  // Comments left on public artifact pages reach the artifact's Workspace agent as a `[report]` (public-host/).
  setCommentDelivery((workspaceId, text) => {
    if (!fleet.state.workspaces.some((w) => w.id === workspaceId)) return false;
    agents.get(workspaceId).report(text);
    return true;
  });
  // A key the Workspace agents start with changed in Settings → Keys & secrets: restart them on it, like a model change.
  onKeyChange((id) => {
    if (id === 'orchestrator-token' || id === 'claude-token') for (const a of agents.all()) a.reconfigure();
  });
  const migrations = new MigrationQueue(fleet);
  onHarnessSettingsChange((next, previous, source) => {
    if (next.orchestrator === previous.orchestrator) return;
    // The Workspace agents follow the primary, except on eve, which stays until the user leaves it (`followPrimaryHarness`).
    if (source === 'primary') followPrimaryHarness(next.orchestrator);
    for (const a of agents.all()) a.reconfigure();
    // Sessions move on a click (the Outdated banner) unless the user opted in to "Move Sessions automatically when idle".
    if (migrationHarness(next.orchestrator) && readAutoMoveSessions()) migrations.applyPrimary(next.orchestrator);
  });
  // The iPhone's Settings page (phone-settings.ts): a narrow, secret-free view of the harness, model and Instabox settings.
  r.use(phoneSettingsRouter({ instabox, reconfigure: () => { for (const a of agents.all()) a.reconfigure(); } }));
  r.get('/session-migrations', (_req, res) => res.json(migrations.list()));
  r.get('/sessions/:id/migrations', (req, res) => res.json(migrationsFor(String(req.params.id))));
  r.post('/sessions/:id/migrate', (req, res) => {
    const o = fleet.orchestrators().find((o) => o.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Session not found' });
    if (!migrationHarness(req.body?.harness)) return void res.status(400).json({ error: 'harness must be claude, codex, or devin' });
    if (o.session?.cloud || !migrationHarness(o.agents[0]?.kind)) return void res.status(409).json({ error: 'Migration currently supports local Claude, Codex, and Devin sessions.' });
    try { res.status(202).json(migrations.enqueue(o.id, req.body.harness)); }
    catch (err) { res.status(409).json({ error: (err as Error).message }); }
  });
  fleet.workspaceAgentState = (id) => agents.state(id);
  fleet.startWorkspaceAgent = (id) => agents.get(id).send(KICKOFF);
  fleet.sendToWorkspaceAgent = (id, text) => agents.get(id).send(text);
  // Outward Composio calls of a Workspace agent wait on its own approval card (composio/proxy.ts).
  setAgentApprover((id) => (v, signal) => agents.get(id).approveOutward(v, signal));
  // A key set or removed in the app: running agents stop, and pick the Composio tools up (or drop them) on their next turn.
  composio.onKeyChange = () => {
    for (const a of agents.all()) a.stop();
  };

  /** Which Anthropic-compatible endpoint and model the Workspace agents run on (workspace-agent/model.ts). */
  r.get('/orchestrator/model', (_req, res) => {
    res.json(orchestratorModelStatus());
  });

  /**
   * `OrchestratorModelUpdate` PATCH → the new `OrchestratorModelStatus`. 400 on a bad body, 409 when the patched
   * field comes from the server env or env file. A saved change stops every running agent (the Composio precedent):
   * each resumes its session on the new endpoint with its next message.
   */
  r.put('/orchestrator/model', async (req, res) => {
    const patch = parseOrchestratorModel(req.body);
    if (!patch) return void res.status(400).json({ error: 'expected {baseUrl?: string|null, model?: string|null, token?: string|null}' });
    // A new endpoint that doesn't answer is refused before it is written; `?force=1` saves it anyway.
    const failure = await preflightOrchestratorConfig(null, { endpoint: patch.baseUrl, skipEndpoint: req.query.force === '1' });
    if (failure) return void res.status(422).json({ error: failure.reason, check: failure.check });
    try {
      const status = updateOrchestratorModel(patch);
      // An empty patch writes nothing; don't restart the agents for it.
      if (patch.baseUrl !== undefined || patch.model !== undefined || patch.token !== undefined) for (const a of agents.all()) a.reconfigure();
      res.json(status);
    } catch (err) {
      res.status(err instanceof OrchestratorModelError ? 409 : 500).json({ error: (err as Error).message });
    }
  });
  /** Which driver and harness the Workspace agents run on (workspace-agent/orchestrator-harness.ts). */
  r.get('/orchestrator/harness', (_req, res) => {
    res.json(orchestratorHarnessView());
  });

  /** The models the harness in effect reports (orchestrator-models.ts); empty when it can't say. */
  r.get('/orchestrator/models', async (_req, res) => {
    res.json(await listOrchestratorModels(agents.all()));
  });

  /**
   * `OrchestratorHarnessUpdate` PATCH → the new `OrchestratorHarnessStatus`. The config is checked first (422, nothing
   * written, when it can't run); a saved change reaches each running agent at the end of its turn (`reconfigure()`), the
   * conversation handed over to the new driver — native session ids don't port.
   */
  r.put('/orchestrator/harness', async (req, res) => {
    const patch = parseOrchestratorHarness(req.body);
    if (!patch) return void res.status(400).json({ error: 'expected {driver?: "sdk"|"acpx"|"eve"|null, harness?: "claude"|"codex"|"devin"|"eve"|null, model?: string|null}' });
    // Nothing is written or stopped when the new config can't run (a missing CLI, no eve key).
    const failure = await preflightOrchestratorConfig(previewOrchestratorHarness(patch));
    if (failure) return void res.status(422).json({ error: failure.reason, check: failure.check });
    try {
      // eve is an orchestrator-only driver: it never becomes the primary harness new Sessions start on.
      applyOrchestratorHarness(patch);
      if (patch.driver !== undefined || patch.harness !== undefined || patch.model !== undefined) for (const a of agents.all()) a.reconfigure();
      res.json(orchestratorHarnessView());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** One-click Revert: the earlier good orchestrator config comes back and the agents move onto it (never automatic). */
  r.post('/orchestrator/revert', (_req, res) => {
    if (!revertToPrevious()) return void res.status(409).json({ error: 'There is no earlier config to go back to.' });
    for (const a of agents.all()) a.reconfigure();
    res.json(orchestratorHarnessView());
  });

  // ---- Sessions on an older config (agent-config.ts): the Outdated banner's data and actions --------------------------
  r.get('/agent-config', (_req, res) => res.json(agentConfigReport(fleet, migrations.list())));
  r.post('/agent-config/apply', (req, res) => {
    const target = configTarget();
    if (!target) return void res.status(409).json({ error: 'The primary agent is OpenCode, which Sessions cannot be moved to.' });
    const ids = req.body?.sessionIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string'))) return void res.status(400).json({ error: 'expected {sessionIds?: string[]}' });
    const outdated = agentConfigReport(fleet, migrations.list()).sessions.filter((row) => row.phase === 'outdated' || row.phase === 'failed');
    const wanted = ids === undefined ? outdated : outdated.filter((row) => (ids as string[]).includes(row.id));
    const queued: string[] = [];
    for (const row of wanted) {
      try { migrations.enqueue(row.id, target); queued.push(row.id); } catch { /* moving already */ }
    }
    res.status(202).json({ queued });
  });
  r.post('/agent-config/cancel', (req, res) => {
    const id = req.body?.sessionId;
    if (typeof id !== 'string') return void res.status(400).json({ error: 'expected {sessionId: string}' });
    res.json({ cancelled: migrations.cancel(id) });
  });
  r.put('/agent-config/settings', (req, res) => {
    if (typeof req.body?.autoMoveSessions !== 'boolean') return void res.status(400).json({ error: 'expected {autoMoveSessions: boolean}' });
    writeAutoMoveSessions(req.body.autoMoveSessions);
    if (req.body.autoMoveSessions) { const t = configTarget(); if (t) migrations.applyPrimary(t); }
    res.json(agentConfigReport(fleet, migrations.list()));
  });

  const note = wireReports(fleet, agents);
  const activity = new Activity(fleet, note);
  agents.activity = activity;
  new Routines(fleet, agents, activity);
  const attention = new Attention(fleet, agents, prompts, emit);
  // Decisions under their chat messages, and re-sent when one is picked (chat-decisions.ts).
  watchDecisions(fleet);
  fleet.sessionPhase = (o) => attention.phase(o);
  fleet.closedSessions = (id) => listClosed(id);
  // Session launches still waiting: for the load to drop, then for a local-agent slot (system/launchers.ts).
  const queuedSpawns = () => {
    const l = loadGuard.snapshot();
    return [...l.queue, ...l.slots.queue];
  };
  onPrMerged((pr, merged) => recordMergedPr(pr.url, merged.at));
  // The Session history's PR chips join the Pull requests list and the PR caches: a state build never calls `gh`.
  const historyJoin = (id: string) => ({ lookupPr: (u: string) => attention.lookupPr(id, u), prsOf: (o: string) => attention.sessionPrUrls(id, o) });
  fleet.agentSessions = (id, orchestrators) => agentSessionRows(id, orchestrators, queuedSpawns(), STATE_ROWS, historyJoin(id));
  fleet.scheduled = (id) => scheduledItems(id);
  // Long-term memory: a playbook rule added is a standing preference, one removed is forgotten; upkeep every 6 h.
  onPlaybookChange((_ws, change) => learnPlaybookChange(change));
  startConsolidation();
  // Artifact quick actions (artifacts/actions.ts): here, because a tap may go to the Workspace agent.
  r.use(
    artifactActionRouter({
      suggestions: new ArtifactSuggestions((prompt) => askHaiku(prompt, SUGGEST_MODEL)),
      orchestrator: (id) => fleet.state.workspaces.flatMap((w) => w.orchestrators).find((o) => o.id === id && o.level === 'project'),
      toSession: async (paneId, text) => void (await promptPane(paneId, text)),
      toWorkspaceAgent: (workspaceId, text) => agents.get(workspaceId).send(text),
      hasWorkspace: (id) => fleet.state.workspaces.some((w) => w.id === id),
    }),
  );
  // A plan page decides itself from inside the app (artifacts/decision.ts): same ledger path as `/attention/outcome`.
  r.use(
    artifactDecisionRouter({
      hasWorkspace: (id) => fleet.state.workspaces.some((w) => w.id === id),
      decide: (id, kind, note) => attention.decide(id, kind, note),
    }),
  );
  // The built-in Session health check (health.ts): classify every active Session, wake the agent only with changes.
  setBuiltinHandler('health', async (rm) => {
    const out = await runHealthCheck(rm.workspaceId, {
      collect: async (since) => {
        const ws = fleet.state.workspaces.find((w) => w.id === rm.workspaceId);
        const sessions = ws?.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === rm.workspaceId) ?? [];
        const repos = await workspaceRepos(ws?.root);
        const sources = {
          repos,
          ship: (o: Parameters<typeof attention.shipFacts>[0]) => attention.shipFacts(o),
          activity: (id: string, ms: number) => activity.recent(id, 40, ms),
          failedTests: (id: string, ms: number) => activity.failedTests(id, ms),
          lastMessage: (pane: string) => fleet.lastMessage(pane),
          isTestCommand,
          agentDied: async (o: Parameters<typeof attention.shipFacts>[0]) => ((await cloudAgentGone(o, o.leadPaneId, 120_000)) ? (agentGone(o.leadPaneId)?.evidence ?? null) : null),
          prRoutine: listReminders(rm.workspaceId, true).some((x) => x.builtin === 'pr-ready' && x.enabled),
          outcome: (o: Parameters<typeof attention.shipFacts>[0]) => {
            const r = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
            return { outcome: outcomeOf(r, o.session?.outcome), delivery: r?.delivery ?? null, decision: r?.decision ?? null };
          },
        };
        return Promise.all(sessions.map((o) => gatherFacts(o, since(o.id), sources)));
      },
      classify: classifyWithHaiku,
    });
    return { message: out.message, summary: out.summary };
  });

  const ws = (req: Request, res: Response) => {
    const w = fleet.state.workspaces.find((x) => x.id === req.params.id);
    if (!w) res.status(404).json({ error: 'Workspace not found' });
    return w;
  };

  // ---- The agent's chat, streamed --------------------------------------------------------
  /**
   * The chat as the app gets it: every message you sent carries its `ack` (transcripts/ack.ts), from the transcript and
   * the agent's live status, and every message that asked a decision carries it (`decision`, chat-decisions.ts).
   * Session names resolve only among this Workspace's own tabs.
   */
  /**
   * The tracker that reads an agent's chat: eve's event stream for the eve driver, the Claude Code JSONL for the SDK
   * and acpx drivers. Both build the same `ChatMessage`s, so everything below is driver-blind.
   */
  type ChatTracker = TranscriptTracker | EveTracker;
  const trackerOf = (a: { workspaceId: string; root: string | null; state: { sessionId: string | null }; chatSource(): 'eve' | 'claude' }): ChatTracker | null => {
    const sessionId = a.state.sessionId;
    if (!sessionId) return null;
    if (a.chatSource() === 'eve') return getEveTracker(sessionId, a.workspaceId, readEveSession);
    return a.root ? getTracker(sessionId, a.root) : null;
  };
  const acked = (workspaceId: string, tracker: ChatTracker) =>
    withAcks(decorate(agentPane(workspaceId), tracker.messages), {
      live: agents.state(workspaceId),
      sessionTargets: tracker.sessionTargets,
      apiErrors: tracker.apiErrors,
      label: (ref) => {
        const own = fleet.state.workspaces.find((w) => w.id === workspaceId)?.orchestrators.filter((o) => o.workspaceId === workspaceId) ?? [];
        const o = own.find((x) => x.id === ref || x.agents.some((g) => g.paneId === ref));
        return o ? o.name : null;
      },
    });
  /**
   * The last ack and decision sent per message, by session id: an ack changes when a turn ends, and a decision when it
   * is picked, with no new transcript line.
   */
  const sentAcks = new Map<string, Map<string, string>>();
  /**
   * Trackers read once: the first read of a tracker is the transcript so far, which viewers load with
   * `GET …/agent`, not news. Keyed by tracker, as in `fleet.ts`: a tracker made again reads from the start again.
   */
  const primed = new WeakSet<ChatTracker>();
  /** Reads one agent's chat source and sends what changed (the 1.5 s poll, and eve's live pulses). */
  const pump = async (a: ReturnType<typeof agents.get>) => {
    const sessionId = a.state.sessionId;
    if (!sessionId) return;
    const tracker = trackerOf(a);
    if (!tracker) return;
    const changed = new Set((await tracker.refresh().catch(() => [])).map((m) => m.id));
    const messages = acked(a.workspaceId, tracker);
    const last = sentAcks.get(sessionId);
    const next = new Map<string, string>();
    for (const m of messages) {
      if (!m.ack && !m.decision) continue;
      const key = JSON.stringify([m.ack ?? null, m.decision ?? null]);
      if (last?.get(m.id) !== key) changed.add(m.id);
      next.set(m.id, key);
    }
    sentAcks.set(sessionId, next);
    if (!primed.has(tracker)) {
      primed.add(tracker);
      return;
    }
    if (changed.size) emit({ type: 'messages', paneIds: [agentPane(a.workspaceId)], sessionId, messages: messages.filter((m) => changed.has(m.id)) });
  };
  setInterval(async () => {
    pruneEveTrackers();
    for (const a of agents.all()) await pump(a);
  }, 1500);
  // eve's event stream pushes as it goes: read it at once (at most every LIVE_CHAT_MS, one read at a time per agent),
  // so its text grows and its tool steps show as they happen, like the Claude driver's live text.
  agents.onChatChanged = livePulse((workspaceId) => pump(agents.get(workspaceId)));

  /** The agent's chat, whole or one page (`pageOf`). Acks are worked out on the whole thread, then paged. */
  const content = async (workspaceId: string, page: { limit: number; before: string | null } | null = null): Promise<ChannelContent> => {
    const a = agents.get(workspaceId);
    // An eve chat is read from the running eve process: opening it starts eve when it isn't (after a server restart).
    if (a.chatSource() === 'eve' && a.state.sessionId) await eveRuntime.ensure().catch(() => {});
    const tracker = trackerOf(a);
    if (!tracker) return { mode: 'transcript', sessionId: a.state.sessionId ?? '', messages: [], ...(page ? { page: { cursor: null, hasMore: false } } : {}) };
    await tracker.refresh();
    const messages = acked(workspaceId, tracker);
    if (!page) return { mode: 'transcript', sessionId: tracker.sessionId, messages };
    return { mode: 'transcript', sessionId: tracker.sessionId, ...pageOf(messages, page) };
  };

  // A chat card's link back to its message (attention.ts `anchor`): the headless agent's chat, or a herdr agent's pane.
  attention.chatMessages = async (paneId) => {
    if (paneId.startsWith('agent:')) {
      const c = await content(paneId.slice('agent:'.length));
      return c.mode === 'transcript' ? c.messages : [];
    }
    const c = await fleet.content(paneId);
    return c?.mode === 'transcript' ? c.messages : [];
  };

  r.get('/workspaces/:id/agent', async (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    res.json({ agent: agents.state(w.id), paneId: agentPane(w.id), content: await content(w.id, pageQuery(req.query)) });
  });

  r.post('/workspaces/:id/agent/messages', async (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    // `[from the Supervisor]` is the Supervisor tool's tag alone: typed text never carries it (transcripts/notice.ts).
    const text = typeof req.body?.text === 'string' ? stripSupervisorTag(req.body.text).trim() : '';
    // Images uploaded first (`POST /workspaces/:id/uploads`): their paths go after the text, one per line (uploads.ts).
    let images: string[];
    try {
      images = attachmentPaths(w.id, req.body?.attachments);
    } catch (err) {
      return void res.status(err instanceof UploadError ? err.status : 400).json({ error: (err as Error).message });
    }
    if (!text && !images.length && !hasChips(req.body?.canvasChips)) return void res.status(400).json({ error: 'text is required' });
    // Canvas chips (canvases/chips.ts): the Workspace's own canvases only; their fenced data follows the text, their PNGs are attachments.
    let body = text;
    try {
      const chips = await withCanvasChips(w.id, text, req.body?.canvasChips);
      body = chips.text;
      images = [...images, ...chips.images];
    } catch (err) {
      return void res.status(err instanceof ChipError || err instanceof UploadError ? err.status : 500).json({ error: (err as Error).message });
    }
    const message = withAttachments(body, images);
    // A typed reply or question on a Needs-you card goes to the Supervisor (card-reply.ts); a button pick resolves as before
    // and the Supervisor is told after. Off / Read-only, or a Supervisor that refuses the turn: it goes on to this agent.
    const tag = parseCardReply(text);
    const card = tag ? attention.card(tag.id) : null;
    let pick = false;
    if (tag && card && card.workspaceId === w.id) {
      pick = isButtonPick(w.id, tag, agentPane(w.id));
      if (!pick) {
        const via = relayTypedReply(fleet, card, tag, clientIdOf(req.body));
        if (via) {
          // The card is answered as it is today (a decision card goes away), whoever reads the words.
          if (via === 'supervisor') replyToDecision(fleet, w.id, text, agentPane(w.id));
          return void res.json({ ok: true, ...(via === 'duplicate' ? { duplicate: true } : { via: 'supervisor' }), agent: agents.state(w.id) });
        }
      }
    }
    // Retry of a message that did go through: answer as sent, don't send it twice (http/client-ids.ts). Through means
    // in the chat, or that very message still waiting in the agent's queue (not any count: it can be off); one the agent dropped is sent again.
    const clientId = clientIdOf(req.body);
    const scope = agentPane(w.id);
    const first = claimedAt(scope, clientId);
    if (first !== null && (agents.get(w.id).hasQueuedMessage(message) || (await arrived(w.id, message, first)))) {
      return void res.json({ ok: true, duplicate: true, agent: agents.state(w.id) });
    }
    releaseClientId(scope, clientId);
    claimClientId(scope, clientId);
    try {
      agents.get(w.id).send(message, (err) => {
        // The route already answered ok: the agent could not take it after all. Give the id back so Retry really sends.
        releaseClientId(scope, clientId);
        logSendFailure(`workspace agent ${w.id}`, `accepted, then not delivered: ${err.message}`);
      });
      // A quick reply (or a typed choice) answers one of the agent's decision cards: the card goes away (chat-ask.ts).
      replyToDecision(fleet, w.id, text, agentPane(w.id));
      if (pick) tellSupervisor(card, `picked "${tag!.text.slice(0, 80)}"`);
      res.json({ ok: true, agent: agents.state(w.id) });
    } catch (err) {
      releaseClientId(scope, clientId);
      logSendFailure(`workspace agent ${w.id}`, (err as Error).message, 409);
      res.status(409).json({ error: (err as Error).message });
    }
  });

  /** Whether the agent's chat has `message` as one of yours since `since` (ms epoch, a little slack for the clocks). */
  const arrived = async (workspaceId: string, message: string, since: number): Promise<boolean> => {
    const tracker = trackerOf(agents.get(workspaceId));
    if (!tracker) return false;
    await tracker.refresh().catch(() => []);
    // As the chat shows it: a reply's words without its header (reply.ts).
    const words = withReply({ id: '', role: 'user', text: message, ts: 0 }).text.trim();
    return tracker.messages.some((m) => m.role === 'user' && m.ts >= since - 5_000 && m.text.includes(words));
  };

  r.post('/workspaces/:id/agent/approval', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const { approvalId, key } = req.body ?? {};
    if (!agents.get(w.id).answer(String(approvalId), String(key))) return void res.status(409).json({ error: 'that question is no longer open' });
    res.json({ ok: true });
  });

  r.post('/workspaces/:id/agent/interrupt', async (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    await agents.get(w.id).interrupt();
    res.json({ ok: true });
  });

  // ---- The tools, for the stdio MCP server (mcp-stdio.ts) the acpx backend points its harness at --------------
  // The stdio process is a child of the harness, not of this server, so it reaches the in-process tool context
  // over these two routes, exactly the pa/mcp.ts → /api/pa/tools pattern. Loopback + X-Shephrd, as everything.

  r.get('/workspaces/:id/agent/tools', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    res.json({ tools: agents.get(w.id).toolList() });
  });

  /**
   * The eve app's per-turn read (eve-agent/agent/instructions.ts, sandbox.ts): the agent's instructions and its folder.
   * Only the eve process this server started can call it: `X-Shephrd-Eve` must be this run's secret (eve/runtime.ts),
   * on top of the guard. The instructions are the same text the other drivers get as their system prompt.
   */
  r.get('/workspaces/:id/agent/eve/context', (req, res) => {
    if (!eveRuntime.checkSecret(req.headers['x-shephrd-eve'])) return void res.status(403).json({ error: 'only the eve process this server runs may read this' });
    const w = ws(req, res);
    if (!w) return;
    try {
      res.json(agents.get(w.id).eveContext());
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  r.post('/workspaces/:id/agent/tools/call', async (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    if (!name) return void res.status(400).json({ error: 'name is required' });
    try {
      res.json({ result: await agents.get(w.id).callTool(name, req.body?.arguments) });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  // ---- Ledger and recall -------------------------------------------------------------------
  r.get('/workspaces/:id/requests', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    res.json(listRequests(w.id, Number(req.query.limit ?? 50)));
  });

  // The plan registry (plan-registry.ts): every plan fleet-planner produced, with its request and status.
  r.get('/workspaces/:id/plans', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    res.json(listPlans(w.id, status as PlanStatus | undefined, Number(req.query.limit ?? 50)));
  });

  r.get('/recall', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : null;
    res.json(await recallAsync(q, workspaceId, Number(req.query.limit ?? 10)));
  });

  // List and delete what was learned (Settings → Memory). Not on the phone's allowlist.
  r.use(memoryRouter());

  // ---- Needs you -----------------------------------------------------------------------------
  /** `attentionFeedId`, answering 404 when it is null. */
  const feedOf = (req: Request, res: Response): string | null => {
    const id = attentionFeedId(fleet, String(req.params.id));
    if (!id) res.status(404).json({ error: 'Workspace not found' });
    return id;
  };

  r.get('/workspaces/:id/attention', (req, res) => {
    const id = feedOf(req, res);
    if (id) res.json(attention.list(id));
  });

  // Everything waiting across Workspaces in one answer, for the widgets (summary.ts): the same lists the app's badge adds
  // up (every Workspace's Needs-you, the idea cards, the Supervisor's), cut to redacted titles. ETag → 304. Read-only; also on the LAN.
  const ideaCardsNow = trackIdeaCards(fleet);
  r.get('/attention/summary', (req, res) => {
    serveSummary(req, res, {
      workspaces: () => fleet.state.workspaces,
      list: (scope) => attention.list(scope),
      ideas: ideaCardsNow,
    });
  });

  // The Pull requests list (attention.ts `workspacePrs`): what the Workspace's Sessions and Workers raised, open or merged,
  // with state and merge-readiness; GitHub is read through the server's cache. Read-only; also on the LAN.
  r.get('/workspaces/:id/pull-requests', async (req, res) => {
    const id = feedOf(req, res);
    if (!id) return;
    try {
      res.json(await attention.workspacePrs(id));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // The PR viewer (pr-review.ts): one PR of the Workspace's repo in full, its diff, and the review writes, each comment
  // also sent to the Session that owns the PR (its chat path; a closed one is reopened, as the app's Reopen does) or,
  // with none, to the Workspace agent. The reads are also on the LAN; the writes are not.
  const prGithub = new PrGithub();
  checkRuns.fn = (ref, sha) => prGithub.checkRunFacts(ref, sha);
  const prReview = new PrReview({
    github: prGithub,
    workspaceRoot: (id) => {
      const w = fleet.state.workspaces.find((x) => x.id === id);
      return w ? (w.root ?? null) : undefined;
    },
    repos: workspaceRepos,
    session: (id, url, head) => attention.prSession(id, url, head),
    toSession: async (orchestratorId, text) => {
      const o = fleet.orchestrators().find((x) => x.id === orchestratorId && x.level !== 'workspace');
      if (!o) throw new Error('its tab is gone');
      await messageLead(fleet, o, text, { answersDecision: false });
    },
    reopen: async (closedId, text) => {
      const out = await reopenSession(fleet, closedId);
      deliverWhenReady(out.paneId, text);
      markActed(out.tabId);
      fleet.publishStateSoon();
      return { tabId: out.tabId, paneId: out.paneId };
    },
    toReopened: (tab, text) => void deliverWhenReady(tab.paneId, text),
    toWorkspaceAgent: (id, text) => {
      agents.get(id).send(text);
    },
    afterMerge: (url) =>
      void prInfo(url, 0)
        .then((pr) => {
          if (pr?.state === 'merged') prMerged.fn?.(pr);
        })
        .catch(() => {}),
  });
  r.use(prReviewRouter(prReview));

  // The PR row actions (pr-actions.ts): the buttons a row of the Pull requests list offers in place, each re-checked
  // against the PR as read now; your per-PR pins and hides; the PRs section's refresh button. Not on the LAN.
  const prTarget = (id: string, n: string, repo?: unknown) => prReview.target(id, n, repo);
  const leadOf = (orchestratorId: string) => fleet.orchestrators().find((x) => x.id === orchestratorId && x.level !== 'workspace');
  // The PR-ready routine (pr-sweep.ts): the built-in `pr-ready` check, a run soon after any PR merges (every other PR's
  // base moved), and the PRs section's refresh. Keeps Session PRs ready to merge; never merges.
  const prSweep = new PrSweep({
    prs: async (id) => (await attention.workspacePrs(id)).prs,
    read: (url, maxAge) => prInfo(url, maxAge),
    owner: (id, row, pr) => attention.sweepOwner(id, row, pr),
    recovery: (url) => attention.recoveryFor(url),
    activeFixes: (id) => attention.activeRecoveries(id),
    fix: (id, items, reopen) => attention.sweepFix(id, items, reopen),
    github: prGithub,
    toSession: async (orchestratorId, text) => {
      const o = leadOf(orchestratorId);
      if (!o) throw new Error('its tab is gone');
      await messageLead(fleet, o, text, { answersDecision: false });
    },
    record: (workspaceId, url, text) => remember({ kind: 'pr', ref: url, workspaceId, text }),
    changed: () => attention.soon(),
    triage: {
      reviews: (ref) => prGithub.reviews(ref),
      ask: (prompt) => askHaiku(prompt),
      // The pick goes to the owning Session's chat; without a live one, to the Workspace agent.
      decision: async (workspaceId, owner, body) => {
        const pane = owner.live ? leadOf(owner.live.id)?.leadPaneId : null;
        return (await recordDecision(fleet, workspaceId, body, pane ?? `agent:${workspaceId}`)).card;
      },
    },
  });
  setBuiltinHandler('pr-ready', async (rm) => {
    const out = await prSweep.run(rm.workspaceId);
    return { message: out.message, summary: out.summary };
  });
  onPrMerged((pr) => {
    void (async () => {
      for (const w of fleet.state.workspaces) if (prInScope(pr.url, await workspaceRepos(w.root))) prSweep.nudge(w.id);
    })().catch(() => {});
  });
  r.use(
    prActionsRouter(
      new PrActions({
        target: prTarget,
        read: (url) => prInfo(url, 15_000),
        facts: (pr) => attention.ctaFacts(pr, allCtaPrefs()),
        merge: (id, url, sha) => attention.mergeListPr(id, url, sha),
        fix: (id, url, code) => attention.fixListPr(id, url, code),
        github: prGithub,
        owner: (id, url, head) => attention.prSession(id, url, head),
        toSession: async (orchestratorId, text) => {
          const o = fleet.orchestrators().find((x) => x.id === orchestratorId && x.level !== 'workspace');
          if (!o) throw new Error('its tab is gone');
          await messageLead(fleet, o, text, { answersDecision: false });
        },
        toWorkspaceAgent: (id, text) => {
          agents.get(id).send(text);
        },
        changed: (url) => attention.prChanged(url),
        record: (workspaceId, url, text) => remember({ kind: 'pr', ref: url, workspaceId, text }),
        refresh: async (id) => {
          if (!fleet.state.workspaces.some((w) => w.id === id)) throw new PrActionError(404, 'Workspace not found');
          await attention.refreshPrs(id);
          // The same pass the routine makes, on what was just read; then the list as it is after it.
          await prSweep.run(id).catch((err) => console.error('[pr-sweep] refresh run failed:', (err as Error).message));
          return attention.workspacePrs(id);
        },
      }),
      { target: prTarget },
    ),
  );

  // The Workspace's combined todo list (workspace-todos.ts): every live Session's open todos grouped by Session, with the PR
  // chips the Pull requests list already knows (cached `prInfo`: no GitHub poll of its own) and the open Needs-you cards
  // as rows (the same `attention.list` cards). Read-only; also on the LAN.
  r.get('/workspaces/:id/todos', async (req, res) => {
    const id = feedOf(req, res);
    if (!id) return;
    try {
      const prs = await attention.workspacePrs(id).then((p) => p.prs, () => []);
      const orchestrators = fleet.state.workspaces.find((w) => w.id === id)?.orchestrators ?? [];
      res.json(buildWorkspaceTodos(id, orchestrators, prs, attention.list(id)));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // Snoozed cards (snooze.ts): the "Snoozed (n)" row. Live through SSE `attention` `snoozed`. Also on the LAN.
  r.get('/workspaces/:id/attention/snoozed', (req, res) => {
    const id = feedOf(req, res);
    if (id) res.json(attention.listSnoozed(id));
  });

  // Cards cleared by themselves (cleared.ts): merged PRs and ended requests, the "Cleared (n)" history row. Live through
  // SSE `attention` `cleared`. Read-only; also on the LAN.
  r.get('/workspaces/:id/attention/cleared', (req, res) => {
    const id = feedOf(req, res);
    if (id) res.json(attention.listCleared(id));
  });

  // Cards an agent is fixing, or that wait on checks (recovery.ts): the "Agents fixing (n)" row. Live through SSE
  // `attention` `recovering`. Read-only; also on the LAN.
  r.get('/workspaces/:id/attention/recovering', (req, res) => {
    const id = feedOf(req, res);
    if (id) res.json(attention.listRecovering(id));
  });

  // Snooze a card until `until` (epoch ms): gone from the list, badges and pushes until then or until it changes.
  r.post('/attention/snooze', (req, res) => {
    try {
      const snooze = attention.snooze(String(req.body?.id ?? ''), Number(req.body?.until));
      const body: AttentionSnoozeResult = { ok: true, snooze };
      res.json(body);
    } catch (err) {
      res.status(err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  r.post('/attention/unsnooze', (req, res) => {
    if (!attention.unsnooze(String(req.body?.id ?? ''))) return void res.status(404).json({ error: 'not snoozed' });
    const body: AttentionSnoozeResult = { ok: true, snooze: null };
    res.json(body);
  });

  r.post('/attention/dismiss', (req, res) => {
    const id = String(req.body?.id ?? '');
    const card = attention.card(id);
    if (!attention.dismiss(id)) return void res.status(404).json({ error: 'no such item' });
    tellSupervisor(card, 'dismissed it');
    res.json({ ok: true });
  });

  // A delivered plan/ops/answer card's buttons: approve / request-changes, done / retry, acknowledge.
  r.post('/attention/outcome', async (req, res) => {
    const { id, decision, note } = req.body ?? {};
    const kinds: OutcomeDecisionKind[] = [...OUTCOME_DECISION_KINDS];
    if (typeof id !== 'string' || !kinds.includes(decision)) return void res.status(400).json({ error: `id and decision (${kinds.join(', ')}) are required` });
    try {
      const card = attention.card(id);
      const out = await attention.decide(id, decision, typeof note === 'string' ? note : null);
      tellSupervisor(card, `chose "${decision}"`);
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // Merge a card's PR (you confirmed it on the card). Also on the LAN for a paired phone (lan/app.ts): `url` pins the PR
  // the confirm showed, and the PR is re-read and refused unless it is open, not a draft, without conflicts and not failing.
  // A refusal or a `gh` failure answers `AttentionMergeError`: one plain line, `gh`'s words under `detail`, and the card
  // with its PR read again, so the card shows what is true now. `anyway: true` (the card's "Merge anyway", only offered with
  // `mergeInfra`) lets failing checks through only when their runs show Actions never started them (not code failures).
  r.post('/attention/merge', async (req, res) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : null;
    try {
      res.json({ ok: true, output: await attention.merge(String(req.body?.id ?? ''), url, { anyway: req.body?.anyway === true }) });
    } catch (err) {
      const body: AttentionMergeError =
        err instanceof MergeError ? { error: err.message, detail: err.detail, item: err.item, recoveryId: err.recoveryId } : { error: "Couldn't merge. Try again.", detail: (err as Error).message.slice(0, 1200), item: null };
      res.status(400).json(body);
    }
  });

  // A card with a PR came into view, or the app came to the front: the card with its PR read fresh (≤ 15 s old, one
  // `gh` call per PR at a time), and every list that changed is pushed as SSE `attention`. Also on the LAN.
  r.get('/attention/pr-status', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id : '';
    if (!id) return void res.status(400).json({ error: 'id is required' });
    try {
      const body: AttentionPrStatus = { item: await attention.prStatus(id) };
      res.json(body);
    } catch (err) {
      res.status(err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // "Fix conflicts" / "Fix checks": the card's Session is asked to fix its PR; a closed one is reopened first. Also on the LAN.
  r.post('/attention/fix', async (req, res) => {
    const { id, problem } = req.body ?? {};
    if (typeof id !== 'string' || (problem !== 'conflicts' && problem !== 'checks')) return void res.status(400).json({ error: 'id and problem (conflicts, checks) are required' });
    try {
      res.json(await attention.fix(id, problem));
    } catch (err) {
      res.status(err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // Dismiss a "✓ Merged" / "Closed" card or an agent's feedback report, and nothing else (the phone's Dismiss; the Mac
  // uses /attention/dismiss).
  r.post('/attention/pr-dismiss', (req, res) => {
    try {
      if (!attention.dismissSettled(String(req.body?.id ?? ''))) return void res.status(404).json({ error: 'no such item' });
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // ---- Standups (the Overview page) ----------------------------------------------------------
  // One card per Workspace (folder), every Workspace (or the one in `?workspaceId=`): the facts of every agent in it
  // (the Workspace agent, if it has started, and each live Project/Session) plus its ledger, rolled up into one
  // summary. Each Workspace's card is built from its own facts only (standups.ts).
  const standups = new Standups({ summarize: summarizeWithHaiku, emit: (workspaceId, card) => emit({ type: 'standups', workspaceId, standups: card ? [card] : [] }) });
  const lastAgentReply = async (workspaceId: string) => {
    const c = await content(workspaceId);
    const msgs = c.mode === 'transcript' ? c.messages : [];
    return [...msgs].reverse().find((m) => m.role === 'assistant' && m.text.trim())?.text ?? null;
  };
  /** One Workspace's standup facts: every agent in it plus its ledger (also a call's starting context, below). */
  const workspaceFacts = async (w: (typeof fleet.state.workspaces)[number]) => {
    const repos = await workspaceRepos(w.root);
    const projects = w.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === w.id);
    const agentFacts = await Promise.all(
      projects.map((o) =>
        projectFacts(o, {
          repos,
          ship: (x) => attention.shipFacts(x),
          reports: (id, wsId, since) => memoriesOf('report', id, wsId, since),
          activity: (id, ms) => activity.recent(id, 12, ms),
          lastMessage: (pane) => fleet.lastMessage(pane),
        }),
      ),
    );
    const a = agents.state(w.id);
    if (workspaceAgentActive(a)) agentFacts.push(await workspaceAgentFacts(a, { repos, lastReply: lastAgentReply }));
    return { facts: { workspaceId: w.id, agents: agentFacts, requests: workspaceRequests(listRequests(w.id, 30), w.id, repos) }, repos };
  };
  r.get('/standups', async (req, res) => {
    const only = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : null;
    const list = fleet.state.workspaces.filter((w) => !only || w.id === only);
    if (only && !list.length) return void res.status(404).json({ error: 'Workspace not found' });
    try {
      const per = await Promise.all(
        list.map(async (w) => {
          const { facts, repos } = await workspaceFacts(w);
          return (await standups.forWorkspace(facts, { repos })).standup;
        }),
      );
      res.json(per.filter((s) => s !== null).sort(byPriority));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ---- Calls: a live voice call with this Workspace's agent (calls/, docs/API.md "Calls") -----------------
  // Here, because a call's context and tools are the Workspace agent's own: its standup facts, Needs-you cards,
  // Sessions and chat. The OpenAI key is read per call and never leaves the server.
  const ownSessions = (id: string) => fleet.state.workspaces.find((w) => w.id === id)?.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === id) ?? [];
  r.use(
    callsRouter(
      (idleSources.calls = new Calls({
        workspace: (id) => {
          const w = fleet.state.workspaces.find((x) => x.id === id);
          return w ? { id: w.id, name: w.name } : null;
        },
        sessions: ownSessions,
        facts: async (id) => {
          const w = fleet.state.workspaces.find((x) => x.id === id);
          if (!w) throw new Error('Workspace not found');
          return (await workspaceFacts(w)).facts;
        },
        attention: (id) => attention.list(id),
        readSession: (paneId, n) => readAgentText(fleet, paneId, n, 7_600), // under calls/tools.ts MAX_OUTPUT, so its fence is never cut
        sendToSession: async (o, prompt) => {
          await sendToSession(o, prompt, null);
        },
        // The same as a message typed into the Workspace agent chat (`POST /workspaces/:id/agent/messages`).
        messageWorkspaceAgent: (id, text) => {
          agents.get(id).send(text);
          replyToDecision(fleet, id, text, agentPane(id));
        },
        // The same as `POST /prompts/:id/answer`.
        answerPrompt: async (id, answer) => {
          const p = pendingPrompts.get(id);
          if (!p) throw new Error('that prompt is no longer waiting');
          if (isProdHostCli(p)) throw new Error('that approval is for a production change on the Shephrd server: only the user can approve it');
          await pendingPrompts.answer(id, answer, undefined, 'workspace-agent');
          const o = fleet.orchestratorOf(p.paneId);
          if (o) markActed(o.id);
        },
        // The same as `POST /attention/outcome`.
        decide: async (id, decision, note) => {
          await attention.decide(id, decision, note);
        },
        apiKey: () => openaiKey(),
        provider: openaiProvider(),
      })),
    ),
  );

  // PR status for the app's chat PR cards and chips. The same cached `gh pr view` the Needs-you feed reads (90 s TTL,
  // refreshed by its minute rebuild), so this never adds a poll of its own. Only GitHub PR URLs reach `gh`.
  r.get('/prs', async (req, res) => {
    const raw = ([] as unknown[]).concat(req.query.url ?? []).map(String);
    const urls = [...new Set(raw)].filter((u) => /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(u)).slice(0, 20);
    const prs = await Promise.all(urls.map((u) => prInfo(u)));
    res.json(prs.filter((p) => p !== null));
  });

  // ---- Closed Projects and Sessions (closing is reversible) ---------------------------------
  r.get('/workspaces/:id/closed-sessions', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    res.json(listClosed(w.id, Number(req.query.limit ?? 25)));
  });

  // The Session history: every Session (live, queued, done, closed, archived), uncapped, with live PR state.
  r.get('/workspaces/:id/agent-sessions', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const rows = agentSessionRows(w.id, w.orchestrators, queuedSpawns(), undefined, historyJoin(w.id));
    const limit = Number(req.query.limit);
    res.json({ total: rows.length, sessions: Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows });
  });

  r.post('/closed-sessions/:id/reopen', async (req, res) => {
    try {
      const out = await reopenSession(fleet, String(req.params.id));
      fleet.publishStateSoon();
      res.json({ ok: true, ...out });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // ---- The tab close button (× and ⌘W in the app) ------------------------------------------
  /** `ClosePreview`: is the tab active, the facts, and with `?summary=1` an AI summary of what's left (≤ 3 s). */
  r.get('/sessions/:id/close-preview', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Session not found' });
    try {
      res.json(await closePreview(fleet, activity, o, { summary: req.query.summary === '1' || req.query.summary === 'true' }));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  /** `{discard?, confirmed?}` → `CloseSessionResult`: the `close_session` path, stopping the agent and its Workers. */
  r.post('/sessions/:id/close', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Session not found' });
    if (o.level === 'workspace') return void res.status(400).json({ error: 'The Workspace agent tab is pinned and cannot be closed.' });
    try {
      const out = await closeFromApp(fleet, activity, o, { discard: req.body?.discard === true, confirmed: req.body?.confirmed === true });
      if (out.closed) fleet.publishStateSoon();
      res.json(out);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ---- Automations: reminders and routines (docs/API.md) ----------------------------------------
  /** A reminder route's failure: 400 for a bad `when`, the cap or the floor; 500 otherwise. */
  const fail = (res: Response, err: unknown) => res.status(isBadRequest(err) ? 400 : 500).json({ error: (err as Error).message });
  /** Reply with a changed reminder (404 when unknown) and push the new state to the app. */
  const changed = <T,>(res: Response, item: T | null, what: string) => {
    if (!item) return void res.status(404).json({ error: `${what} not found` });
    fleet.publishStateSoon();
    res.json(item);
  };

  r.get('/workspaces/:id/scheduled', (req, res) => {
    const w = ws(req, res);
    if (w) res.json(scheduledItems(w.id));
  });

  r.get('/workspaces/:id/reminders', (req, res) => {
    const w = ws(req, res);
    if (w) res.json(listReminders(w.id));
  });

  /** A reminder from the app (`createdBy: 'user'`). `session` is a tab id, name or branch in this Workspace. */
  r.post('/workspaces/:id/reminders', (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const { title, task, when, timezone, session } = req.body ?? {};
    if (typeof task !== 'string' || !task.trim()) return void res.status(400).json({ error: 'task is required' });
    if (typeof when !== 'string' || !when.trim()) return void res.status(400).json({ error: 'when is required' });
    let orchestratorId: string | null = null;
    if (typeof session === 'string' && session.trim()) {
      const ref = session.trim();
      const o = w.orchestrators.find((x) => x.id === ref || x.name === ref || x.session?.branch === ref);
      if (!o) return void res.status(400).json({ error: `no Session "${ref}" in this Workspace` });
      orchestratorId = o.id;
    }
    try {
      const out = addReminder({ workspaceId: w.id, orchestratorId, title: typeof title === 'string' ? title : undefined, task, when, timezone: typeof timezone === 'string' ? timezone : undefined, createdBy: 'user' });
      if (!out.deduped) fleet.publishStateSoon();
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/reminders/:id/cancel', (req, res) => {
    changed(res, cancelReminder(String(req.params.id)), 'Reminder');
  });

  r.post('/reminders/:id/snooze', (req, res) => {
    const f = req.body?.for;
    if (typeof f !== 'string' || !f.trim()) return void res.status(400).json({ error: 'for is required ("1h", "tomorrow 9am")' });
    try {
      changed(res, snoozeReminder(String(req.params.id), f), 'Reminder');
    } catch (err) {
      fail(res, err);
    }
  });

  r.patch('/reminders/:id', (req, res) => {
    const { enabled, when } = req.body ?? {};
    if (enabled !== undefined && typeof enabled !== 'boolean') return void res.status(400).json({ error: 'enabled must be a boolean' });
    if (when !== undefined && (typeof when !== 'string' || !when.trim())) return void res.status(400).json({ error: 'when must be a non-empty string' });
    if (!getReminder(String(req.params.id))) return void res.status(404).json({ error: 'Reminder not found' });
    try {
      changed(res, updateReminder(String(req.params.id), { enabled, when }), 'Reminder');
    } catch (err) {
      fail(res, err);
    }
  });

  r.use(
    schedulerRunsRouter({
      hasWorkspace: (id) => fleet.state.workspaces.some((x) => x.id === id),
      itemWorkspace: (kind, id) => (kind === 'reminder' ? getReminder(id) : getRoutine(id))?.workspaceId ?? null,
    }),
  );

  r.post('/routines/:id/cancel', (req, res) => {
    changed(res, cancelRoutine(String(req.params.id)), 'Routine');
  });

  // ---- The todo list: archive done Projects and Sessions (list-items.ts) -----------------------
  /** The Workspace a list item (a live tab or a closed one, by tab id) belongs to. */
  const itemWorkspace = (orchestratorId: string): string | null => {
    const live = fleet.orchestrators().find((o) => o.id === orchestratorId);
    if (live) return live.workspaceId;
    for (const w of fleet.state.workspaces) if (w.closedSessions.some((c) => c.orchestratorId === orchestratorId)) return w.id;
    return null;
  };
  const republish = async () => {
    await fleet.sync().catch(() => {});
    fleet.publishStateSoon();
  };

  r.post('/projects/:id/archive', async (req, res) => {
    const id = String(req.params.id);
    const workspaceId = itemWorkspace(id);
    if (!workspaceId) return void res.status(404).json({ error: 'No such Project or Session' });
    const times = archiveItem(id, workspaceId);
    await republish();
    res.json({ ok: true, ...times });
  });

  r.post('/projects/:id/unarchive', async (req, res) => {
    const id = String(req.params.id);
    if (!itemWorkspace(id)) return void res.status(404).json({ error: 'No such Project or Session' });
    const times = unarchiveItem(id);
    await republish();
    res.json({ ok: true, ...times });
  });

  r.post('/workspaces/:id/archive-done', async (req, res) => {
    const w = ws(req, res);
    if (!w) return;
    const done = [...w.orchestrators.filter((o) => o.level === 'project'), ...w.closedSessions].filter((i) => i.completedAt && !i.archivedAt);
    const ids = [...new Set(done.map((i) => ('orchestratorId' in i ? i.orchestratorId : i.id)))];
    for (const id of ids) archiveItem(id, w.id);
    await republish();
    res.json({ ok: true, archived: ids.length });
  });

  // ---- Session-side tools (shephrd MCP server in each Session's Claude Code) -----------------
  /**
   * The shephrd Claude Code plugin's hooks (plugins/claude-code/hooks/activity.mjs): live activity from inside a session,
   * as it happens. See activity.ts.
   */
  r.post('/hooks/claude', (req, res) => {
    const b = req.body ?? {};
    const pane = req.headers['x-shephrd-pane'];
    if (typeof pane !== 'string' || !pane || typeof b.event !== 'string') return void res.status(400).json({ error: 'X-Shephrd-Pane and event are required' });
    const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : undefined);
    // A new prompt typed, or the turn ended: no hook on that pane is still waiting (prompts/pending.ts).
    if (b.event === 'UserPromptSubmit' || b.event === 'Stop') pendingPrompts.clearPane(pane);
    // That tool ran, so its permission was answered in the terminal.
    if (b.event === 'PostToolUse') pendingPrompts.ranTool(pane, str(b.tool, 80), str(b.input, 400));
    // The telemetry store (server/src/telemetry/) keeps every hook as a record of what the Session did; it never throws.
    recordHook(fleet, pane, b);
    const known = activity.record({ event: b.event, paneId: pane, tool: str(b.tool, 80), input: str(b.input, 400), output: str(b.output, 2000), prompt: str(b.prompt, 400), message: str(b.message, 400) });
    res.json({ ok: true, known });
  });

  /** Routines in a Workspace, newest first (active and finished). */
  r.get('/workspaces/:id/routines', (req, res) => {
    const w = ws(req, res);
    if (w) res.json(listRoutines(w.id));
  });

  /** `add_routine` from a Project agent (shephrd MCP): a check on its own Project; when true, the Workspace agent is pinged. */
  r.post('/mcp/routines', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      const { title, prUrl, question, everyMin, hours } = req.body ?? {};
      if (typeof title !== 'string' || !title.trim()) throw new ScopeError(400, 'title is required');
      const check = typeof prUrl === 'string' && prUrl ? { kind: 'pr-merged' as const, prUrl } : { kind: 'question' as const, question: typeof question === 'string' ? question : '' };
      const routine = addRoutine({
        workspaceId: caller.workspace.id,
        orchestratorId: caller.level === 'workspace' ? null : caller.orchestrator.id,
        title,
        check,
        everyMin: typeof everyMin === 'number' ? everyMin : undefined,
        hours: typeof hours === 'number' ? hours : undefined,
        createdBy: caller.paneId,
      });
      res.json({ id: routine.id, everyMin: routine.everyMs / 60_000, expiresAt: new Date(routine.expiresAt).toISOString() });
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 400).json({ error: (err as Error).message });
    }
  });

  // ---- Reminders for a Workspace agent running as a Claude Code tab (shephrd plugin MCP) ------
  /** The calling Workspace agent; a Project agent or a Worker is a 403 (reminders are the Workspace agent's). */
  const workspaceCaller = (req: Request) => {
    const pane = req.headers['x-shephrd-pane'];
    const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
    if (caller.level !== 'workspace') throw new ScopeError(403, 'reminders are for the Workspace agent; a Project agent waits with add_routine');
    return caller;
  };
  const mcpFail = (res: Response, err: unknown) =>
    res.status(err instanceof ScopeError ? err.status : isBadRequest(err) ? 400 : 500).json({ error: (err as Error).message });

  r.get('/mcp/reminders', (req, res) => {
    try {
      res.json(listForTool(listReminders(workspaceCaller(req).workspace.id)));
    } catch (err) {
      mcpFail(res, err);
    }
  });

  r.post('/mcp/reminders', (req, res) => {
    try {
      const caller = workspaceCaller(req);
      const out = addReminderFromTool(caller.workspace, req.body ?? {}, 'workspace agent');
      if (!out.deduped) fleet.publishStateSoon();
      res.json(out.result);
    } catch (err) {
      mcpFail(res, err);
    }
  });

  r.post('/mcp/reminders/:id/cancel', (req, res) => {
    try {
      const item = cancelForTool(workspaceCaller(req).workspace.id, String(req.params.id));
      if (!item) return void res.status(404).json({ error: `No reminder ${req.params.id} in this Workspace` });
      fleet.publishStateSoon();
      res.json(compactReminder(item));
    } catch (err) {
      mcpFail(res, err);
    }
  });

  r.post('/mcp/reminders/:id/snooze', (req, res) => {
    try {
      const item = snoozeForTool(workspaceCaller(req).workspace.id, String(req.params.id), req.body?.for);
      if (!item) return void res.status(404).json({ error: `No reminder ${req.params.id} in this Workspace` });
      fleet.publishStateSoon();
      res.json(compactReminder(item));
    } catch (err) {
      mcpFail(res, err);
    }
  });

  // ---- Chat cards from a Workspace agent running as a Claude Code tab (shephrd plugin MCP) -----
  /** `answer_question` / `ask_decision`: the Workspace agent only, written in its own tab's chat. */
  const chatCard = (record: typeof recordAnswer) => async (req: Request, res: Response) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      if (caller.level !== 'workspace') throw new ScopeError(403, 'answer_question and ask_decision are for the Workspace agent; a Project agent reports with report_to_workspace');
      res.json({ ok: true, ...(await record(fleet, caller.workspace.id, (req.body ?? {}) as Record<string, unknown>, caller.orchestrator.leadPaneId)) });
    } catch (err) {
      res.status(err instanceof ScopeError || err instanceof OutcomeError ? err.status : 500).json({ error: (err as Error).message });
    }
  };
  r.post('/mcp/answer', chatCard(recordAnswer));
  r.post('/mcp/decision', chatCard(recordDecision));

  r.post('/mcp/report', async (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      // A pane Shephrd started for an idea (a Codex job) belongs to no Orchestrator: it is acknowledged and its idea
      // re-checked, nothing else (ideas/job-caller.ts). Any other unknown pane is the 403 below.
      if (typeof pane === 'string' && pane && !fleet.orchestratorOf(pane)) {
        const job = resolveIdeaJob(fleet.snapshot, pane);
        if (job) {
          console.log(`[ideas] ${job.ideaId}: ${pane} reported ${String((req.body ?? {}).status ?? '')}`);
          return void res.json(await acknowledgeIdeaReport(job, liveIdeaPipeline()));
        }
      }
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      const o = caller.orchestrator;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const { status, summary, needs } = body;
      if (typeof summary !== 'string' || !summary.trim()) throw new ScopeError(400, 'summary is required');
      // A Session may not report delivered or done with items on its todo list still pending or in progress.
      // Not a Worker: `o` is its Project's tab, whose list it can't touch (the todo tools are 403 for it), and its own
      // "done" is one subtask finished, not the Session's.
      if (caller.level !== 'worker' && (status === 'delivered' || status === 'done')) {
        const unfinished = unfinishedMessage(getTodos(o.id));
        if (unfinished) throw new ScopeError(409, unfinished);
      }
      // Choices for the user (`choices`, with `question`): a decision card, and buttons under this message in the
      // Session's chat. A pick is typed into the Session's own pane, so it goes to the Session, not through the agent.
      // First, so bad `choices` are refused before anything else is saved.
      let asked = '';
      let decisionCard: string | null = null;
      // What the card check did (card-dedupe.ts): created / updated, and what it superseded. Sent back to the agent.
      let cardResult: object | null = null;
      if (Array.isArray(body.choices) && body.choices.length) {
        const question = [body.question, needs, summary].find((x): x is string => typeof x === 'string' && !!x.trim())!;
        const context = typeof body.context === 'string' ? body.context : question === summary ? null : summary;
        const callerPane = typeof pane === 'string' && pane ? pane : o.leadPaneId;
        const card = await recordDecision(
          fleet,
          o.workspaceId,
          { question, context, headline: body.headline, choices: body.choices, refs: body.refs, updates: body.updates, supersedes: body.supersedes },
          callerPane,
          { requestId: o.session?.requestId ?? null },
        );
        decisionCard = card.card;
        cardResult = card;
        asked = ` It asked the user to decide (card ${card.card}, buttons in its chat; ${card.result}); their pick goes straight to the Session, so don't ask again.`;
      }
      let reqRec = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
      // Media its request already holds from earlier reports, before this one's is merged in (the visual-proof check).
      const earlierMedia = reqRec?.media?.length ?? 0;
      let delivered = '';
      // QA screenshots and recordings (`media`): a path in its own checkout is copied into the data dir (media.ts).
      const ws = fleet.state.workspaces.find((w) => w.id === o.workspaceId);
      const roots = [o.session?.path ?? ws?.root].filter((x): x is string => !!x);
      const { media, skipped } = readMedia(body.media, typeof body.cwd === 'string' ? body.cwd : undefined, roots);
      if (media.length) {
        if (!reqRec) {
          reqRec = newRequest(o.workspaceId, o.name, null);
          reqRec.sessions.push({ orchestratorId: o.id, paneId: o.leadPaneId, label: o.name });
        }
        reqRec.media = mergeMedia([reqRec.media, media], 20);
        saveRequest(reqRec);
        emit({ type: 'request', request: reqRec });
        attention.soon();
      }
      if (status === 'delivered') {
        // A plan/ops/answer Session hands its result over: checked against its declared outcome, stored on its request.
        const d = readDelivery(body, outcomeOf(reqRec, o.session?.outcome), o.id);
        if (media.length) d.media = media;
        if (d.artifactId) {
          const a = getArtifact(d.artifactId);
          if (!a || a.workspaceId !== o.workspaceId) throw new OutcomeError(400, `No artifact ${d.artifactId} in this Workspace: publish it with publish_artifact first.`);
        } else if (d.path || (typeof body.content === 'string' && body.content.trim())) {
          // A file in the checkout, or the document itself (`content`: Markdown or HTML, sniffed), is published
          // for it as an artifact, so the card opens it inline and it outlives the worktree.
          const source = d.path ? { path: d.path, cwd: typeof body.cwd === 'string' ? body.cwd : undefined } : { content: body.content as string };
          const title = `${d.outcome === 'plan' ? 'Plan' : d.outcome === 'ops' ? 'Ops' : 'Answer'}: ${o.name}`;
          const out = publishAndAnnounce(fleet, { title, kind: d.outcome === 'plan' ? 'plan' : 'report', summary: d.summary.slice(0, 200), suggestedActions: body.suggestedActions, ...source }, publisherFor(fleet, caller));
          d.artifactId = out.artifact.id;
        }
        if (!reqRec) {
          reqRec = newRequest(o.workspaceId, o.name, null);
          reqRec.sessions.push({ orchestratorId: o.id, paneId: o.leadPaneId, label: o.name });
        }
        // A delivery while its card is still up updates that card (the same `outcome:<request>` id).
        const redelivered = !!reqRec.delivery && !reqRec.decision;
        applyDelivery(reqRec, d);
        saveRequest(reqRec);
        if (d.outcome === 'plan') registerPlan(reqRec, { title: typeof body.headline === 'string' && body.headline.trim() ? body.headline.trim() : d.summary, artifactId: d.artifactId, path: d.path });
        // A Prod watch research Session's answer is read by the anomaly pipeline (prodwatch/pipeline.ts).
        if (d.outcome === 'answer') deliveryTap.delivered?.({ requestId: reqRec.id, requestText: reqRec.text, text: `${d.summary}\n${d.details ?? ''}` });
        // A delivery is one card per request (re-delivering updates it). Cards it covers go as superseded: a decision
        // or "asking you" card about the same work, or the cards named in `supersedes` (card-dedupe.ts).
        {
          const open = openCardFacts(fleet, o.workspaceId);
          const card = `outcome:${reqRec.id}`;
          const title = typeof body.headline === 'string' && body.headline.trim() ? body.headline.trim() : d.summary;
          const plan = planCard(
            { card, kind: d.outcome, title, requestId: reqRec.id, text: title, prs: prKeys([], [d.link]), sessions: [o.id], branches: o.session?.branch ? [o.session.branch] : [], asker: null, at: Date.now() },
            open.facts,
            { supersedes: readExplicit(body).supersedes },
            false,
          );
          applySupersedes(fleet, o.workspaceId, plan, open.items, { card, title });
          if (redelivered) plan.update = { card, kind: d.outcome, title, requestId: reqRec.id, text: title, prs: [], sessions: [o.id], branches: [], asker: null, at: Date.now() };
          cardResult = { ...dedupeResult(plan, card) };
        }
        // A durable memory of what came out of the request (memory/learn.ts).
        learnOutcome(o.workspaceId, reqRec.id, `Delivered ${d.outcome} from "${o.name}"${d.artifactId ? ` (${d.artifactId})` : ''}${d.link ? ` ${d.link}` : ''}`, reqRec.text, d.summary);
        emit({ type: 'request', request: reqRec });
        attention.soon();
        delivered = agentDeliveredText(d, reqRec.id);
      }
      // A Prod watch fix Session's PR (or its failure) moves its anomaly's card (prodwatch/pipeline.ts).
      if (typeof status === 'string') reportTap.reported?.({ status, requestText: reqRec?.text ?? '', summary, needs: typeof needs === 'string' ? needs : '' });
      // Visual proof (visual-proof.ts): a feature/bug PR report with no media anywhere on its request is recorded, but
      // the result asks for media. Plan, ops and answer Sessions are exempt.
      const mediaMissing = mediaWarning(status, outcomeOf(reqRec, o.session?.outcome), media.length, earlierMedia);
      // A new report wakes the Session's snoozed cards (what's behind them moved).
      attention.reported(o.id, typeof status === 'string' ? status : undefined);
      // A recovering card hears it too: `blocked` is the Session saying only the user can unblock it (recovery.ts).
      attention.recoveryReported(o.id, { status: typeof status === 'string' ? status : '', summary: summary.trim(), needs: typeof needs === 'string' ? needs : null, askCard: decisionCard });
      const text = `"${o.name}" (${o.id}) reports [${typeof status === 'string' ? status : 'update'}]: ${summary.trim()}${typeof needs === 'string' && needs.trim() ? ` — needs: ${needs.trim()}` : ''}${delivered}${asked}`;
      remember({ kind: 'report', ref: o.id, workspaceId: o.workspaceId, text });
      agents.ownReport(o.workspaceId, {
        ref: o.id,
        status: typeof status === 'string' ? status : null,
        text: `${text}${reqRec ? ` (request ${reqRec.id})` : ''}`,
        carriesRequest: !!(typeof needs === 'string' && needs.trim()) || !!delivered || !!asked,
      });
      res.json({ ok: true, delivered: 'workspace agent', ...(decisionCard ? { decision: decisionCard } : {}), ...(cardResult ? { card: cardResult } : {}), ...(media.length ? { media: media.length } : {}), ...(skipped.length ? { mediaSkipped: skipped } : {}), ...(mediaMissing ? { warning: mediaMissing } : {}), ...(reqRec?.delivery && status === 'delivered' ? { outcome: reqRec.delivery.outcome, artifactId: reqRec.delivery.artifactId ?? null } : {}) });
    } catch (err) {
      const code = err instanceof ScopeError || err instanceof OutcomeError ? err.status : (err as { status?: number }).status ?? 500;
      res.status(code).json({ error: (err as Error).message });
    }
  });

  /**
   * `submit_feedback` (shephrd MCP): a Project or Worker flags a problem to the Workspace agent — stuck, repeated
   * failures, something weird (workspace-agent/feedback.ts). Stored, delivered for triage at once, and shown to the
   * user as an informational `report` "Needs you" card. The Workspace agent triages; feedback is not its own tool.
   */
  r.post('/mcp/feedback', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      if (caller.level === 'workspace') throw new ScopeError(403, 'the Workspace agent triages feedback (triage_feedback) rather than submitting it');
      const body = readFeedbackBody(req.body);
      const o = caller.orchestrator;
      const report = submitFeedback({
        workspaceId: caller.workspace.id,
        orchestratorId: o.id,
        paneId: caller.paneId,
        reporter: caller.level === 'worker' ? `${o.name} (a Worker)` : o.name,
        ...body,
      });
      remember({ kind: 'report', ref: o.id, workspaceId: caller.workspace.id, text: `Feedback ${report.id} (${report.category}) from "${o.name}": ${report.title}` });
      agents.get(caller.workspace.id).report(feedbackReportText(report, o.id));
      attention.soon();
      res.json({ ok: true, id: report.id, delivered: 'workspace agent', note: 'The Workspace agent triages it and the user sees it as an informational card. Keep working on your own task meanwhile; do not wait for the triage.' });
    } catch (err) {
      res.status(err instanceof ScopeError || err instanceof FeedbackError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // `list_open_cards`: the caller's Workspace's open "Needs you" cards (and decisions answered in the last two hours),
  // so an agent can pass `updates` / `supersedes` on purpose (card-dedupe.ts). Any level: Sessions and the Workspace agent.
  r.get('/mcp/cards', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      res.json(openCardSummaries(fleet, caller.workspace.id));
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // `pr_list`: every PR of the caller's Workspace repo (repo-prs.ts), filtered by state, author, checks, mergeable. Read-only; any level.
  r.get('/mcp/prs', async (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      let filter;
      try {
        filter = parsePrFilter(req.query as Record<string, unknown>);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      res.json(await listPrs(caller.workspace.root ?? null, filter));
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // `resolve_card {card, reason}`: the Workspace agent takes an open card of its own Workspace off "Needs you", with a
  // reason kept in the Cleared history (chat-ask.ts `resolveCard`). Workspace agent only.
  r.post('/mcp/cards/resolve', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      if (caller.level !== 'workspace') throw new ScopeError(403, 'resolve_card is for the Workspace agent; a Project agent reports with report_to_workspace');
      res.json(resolveCard(caller.workspace.id, (req.body ?? {}) as Record<string, unknown>));
    } catch (err) {
      res.status(err instanceof ScopeError || err instanceof ResolveCardError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  // `read_report` (Workspace agent): the full stored text of a delivered report, by request, Session or artifact id.
  r.get('/mcp/reports/:id', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      if (caller.level !== 'workspace') throw new ScopeError(403, 'read_report is for the Workspace agent; a Project agent has its own report in what it sent');
      const found = findReport(caller.workspace.id, String(req.params.id));
      if (!found) return void res.status(404).json({ error: `No delivered report for ${String(req.params.id)}.` });
      res.json(found);
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  r.get('/mcp/recall', async (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const caller = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      res.json(await recallAsync(String(req.query.q ?? ''), caller.workspace.id, Number(req.query.limit ?? 8)));
    } catch (err) {
      res.status(err instanceof ScopeError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  return Object.assign(r, { agents });
}
