import express, { type Response } from 'express';
import { TAB_AGENT_KINDS, type TabAgentKind, type WorkerContent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { HerdrError, readPane } from '../herdr/client.ts';
import type { Interviews } from '../alignment/interview.ts';
import type { Scheduler } from '../calendar/scheduler.ts';
import { startWorkspaceAgent } from '../hierarchy/workspace-agent.ts';
import { autoStartWorkspaceAgent } from '../hierarchy/auto-start.ts';
import { getPlan } from '../store/plans.ts';
import { livePlan } from '../store/plan-live.ts';
import { audit } from '../audit.ts';
import { AlignmentError, getAlignment, latestAlignment } from '../store/alignments.ts';
import { MeetingError, createMeeting, dayRange, deleteMeeting, listMeetings, readMeeting, updateMeeting } from '../store/meetings.ts';
import { parseEnrichSettings, readEnrichSettings, writeEnrichSettings } from '../workspace-agent/enrich.ts';
import { parseHarnessSettings, readHarnessSettings, writeHarnessSettings } from '../settings.ts';

/**
 * The Mac app's routes for what Shephrd adds on top of the fleet: the Workspace agent, Project plans and Workers,
 * the calendar, and voice interviews. Mounted under `/api` (docs/API.md).
 */

function fail(res: Response, err: unknown) {
  if (err instanceof MeetingError || err instanceof AlignmentError) return void res.status(400).json({ error: err.message });
  const status = err instanceof HerdrError && err.code === 'socket' ? 503 : 500;
  res.status(status).json({ error: (err as Error).message });
}

const AGENT_KINDS = TAB_AGENT_KINDS;

export function shephrdRouter(fleet: Fleet, interviews: Interviews, scheduler: Scheduler) {
  const r = express.Router();

  // ---- Settings ---------------------------------------------------------------------

  /**
   * `HarnessSettings`: the primary harness per level, edited in the apps (Settings → General on the Mac, the phone's
   * All-projects list). `PUT` takes either or both fields and answers with the whole stored object.
   */
  r.get('/settings', (_req, res) => {
    res.json(readHarnessSettings());
  });

  r.put('/settings', (req, res) => {
    const parsed = parseHarnessSettings(req.body);
    if (!parsed) return void res.status(400).json({ error: `expected {orchestrator, worker} with values in ${TAB_AGENT_KINDS.join(', ')}` });
    const settings = { ...readHarnessSettings(), ...parsed };
    writeHarnessSettings(settings);
    res.json(settings);
  });

  /** `EnrichSettings`: prompt enrichment before a Session starts. `PUT` takes any of `enabled`, `model`, `timeoutSeconds`. */
  r.get('/settings/enrich', (_req, res) => {
    res.json(readEnrichSettings());
  });

  r.put('/settings/enrich', (req, res) => {
    const parsed = parseEnrichSettings(req.body);
    if (!parsed) return void res.status(400).json({ error: 'expected {enabled?, model?, timeoutSeconds?}' });
    const settings = { ...readEnrichSettings(), ...parsed };
    writeEnrichSettings(settings);
    res.json(settings);
  });

  // ---- Hierarchy ------------------------------------------------------------------

  r.post('/workspaces/:id/workspace-agent', async (req, res) => {
    const ws = fleet.state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return void res.status(404).json({ error: 'Workspace not found' });
    if (ws.workspaceAgentId) return void res.status(409).json({ error: 'this Workspace already has a Workspace agent', tabId: ws.workspaceAgentId });
    const kind = (req.body?.kind ?? readHarnessSettings().orchestrator) as TabAgentKind;
    if (!AGENT_KINDS.includes(kind)) return void res.status(400).json({ error: `kind must be one of ${AGENT_KINDS.join(', ')}` });
    try {
      res.json(await startWorkspaceAgent(ws, kind));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/orchestrators/:id/plan', (req, res) => {
    const plan = getPlan(req.params.id);
    if (!plan) return void res.status(404).json({ error: 'no plan reported yet' });
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    res.json(o ? livePlan(plan, o.spawned) : plan);
  });

  /** Every Worker of a Project with what it has said: the "Subagents" sheet. */
  r.get('/orchestrators/:id/workers', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Orchestrator not found' });
    try {
      const out: WorkerContent[] = await Promise.all(
        o.spawned.map(async (w): Promise<WorkerContent> => {
          const content = await fleet.content(w.paneId).catch(() => null);
          return {
            paneId: w.paneId,
            kind: w.kind,
            status: w.status,
            messages: content?.mode === 'transcript' ? content.messages.slice(-80) : null,
            terminal: content?.mode === 'terminal' ? content.text : content ? null : await readPane(w.paneId, 80).catch(() => null),
          };
        }),
      );
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  /** Coverage: does the model account for every agent herdr runs? The app's coverage indicator and verify scripts poll it. */
  r.get('/audit', (_req, res) => {
    res.json(audit(fleet.snapshot, fleet.state, (paneId) => fleet.transcriptState(paneId)));
  });

  /**
   * The herdr plugin's `workspace.created` hook: start the new Workspace's Workspace agent (hierarchy/auto-start.ts).
   * Answers once it has decided: `{started, tabId, paneId}` or `{started: false, reason}`.
   */
  r.post('/hooks/workspace-created', async (req, res) => {
    const id = req.body?.workspaceId;
    if (typeof id !== 'string' || !id) return void res.status(400).json({ error: 'workspaceId is required' });
    try {
      res.json(await autoStartWorkspaceAgent(fleet, id, AGENT_KINDS.includes(req.body?.kind) ? req.body.kind : readHarnessSettings().orchestrator));
    } catch (err) {
      fail(res, err);
    }
  });

  /** The herdr plugin (plugins/herdr) saw an agent status change or a rename: refresh now, not on the 5 s poll. */
  r.post('/hooks/herdr', (_req, res) => {
    fleet.refreshNow();
    res.json({ ok: true });
  });

  // ---- Calendar ---------------------------------------------------------------------

  r.get('/meetings', (req, res) => {
    const day = dayRange();
    const from = Number(req.query.from ?? day.from);
    const to = Number(req.query.to ?? day.to);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 62 * 86_400_000) {
      return void res.status(400).json({ error: 'from/to must be ms epoch, at most 62 days apart' });
    }
    res.json(listMeetings(from, to));
  });

  r.post('/meetings', (req, res) => {
    try {
      const m = createMeeting(readMeeting(req.body), { subtitle: typeof req.body?.subtitle === 'string' ? req.body.subtitle : null });
      scheduler.publish();
      res.json(m);
    } catch (err) {
      fail(res, err);
    }
  });

  r.patch('/meetings/:id', (req, res) => {
    try {
      const m = updateMeeting(req.params.id, req.body ?? {});
      if (!m) return void res.status(404).json({ error: 'meeting not found' });
      scheduler.publish();
      res.json(m);
    } catch (err) {
      fail(res, err);
    }
  });

  r.delete('/meetings/:id', (req, res) => {
    if (!deleteMeeting(req.params.id)) return void res.status(404).json({ error: 'meeting not found' });
    scheduler.publish();
    res.json({ ok: true });
  });

  r.post('/meetings/:id/start', async (req, res) => {
    try {
      const started = await scheduler.startNow(req.params.id);
      if (!started) return void res.status(404).json({ error: 'meeting not found' });
      res.json(started);
    } catch (err) {
      fail(res, err);
    }
  });

  // ---- Alignment interviews ---------------------------------------------------------

  r.post('/alignments', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.body?.orchestratorId);
    if (!o) return void res.status(404).json({ error: 'Orchestrator not found' });
    const topic = typeof req.body?.topic === 'string' && req.body.topic.trim() ? req.body.topic.trim() : o.plan?.title ?? o.name;
    try {
      res.json(await interviews.start(o, topic, typeof req.body?.meetingId === 'string' ? req.body.meetingId : null));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/alignments', (req, res) => {
    const id = typeof req.query.orchestratorId === 'string' ? req.query.orchestratorId : '';
    const ids = id ? [id] : fleet.orchestrators().map((o) => o.id);
    res.json(ids.map(latestAlignment).filter(Boolean));
  });

  r.get('/alignments/:id', (req, res) => {
    const a = getAlignment(req.params.id);
    if (!a) return void res.status(404).json({ error: 'alignment not found' });
    res.json(a);
  });

  r.post('/alignments/:id/answer', async (req, res) => {
    const { questionId, answer } = req.body ?? {};
    if (typeof questionId !== 'string' || typeof answer !== 'string' || !answer.trim()) {
      return void res.status(400).json({ error: 'questionId and a non-empty answer are required' });
    }
    try {
      res.json(await interviews.answer(req.params.id, questionId, answer));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/alignments/:id/pause', (req, res) => {
    try {
      res.json(interviews.pause(req.params.id));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/alignments/:id/resume', (req, res) => {
    try {
      res.json(interviews.resume(req.params.id));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/alignments/:id/end', async (req, res) => {
    try {
      res.json(await interviews.end(req.params.id));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
