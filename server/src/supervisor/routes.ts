import express from 'express';
import { SUPERVISOR_ID, SUPERVISOR_PANE_ID, type ChannelContent, type LanDevice, type ServerEvent, type SupervisorResponse } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { RateLimiter } from '../lan/pairing.ts';
import { claimClientId, claimedAt, clientIdOf, releaseClientId } from '../http/client-ids.ts';
import { getTracker, type TranscriptTracker } from '../transcripts/claude.ts';
import { withAcks } from '../transcripts/ack.ts';
import { pageOf, pageQuery } from '../transcripts/page.ts';
import { withReply } from '../transcripts/reply.ts';
import { MAX_UPLOAD_BYTES, UPLOADS_PER_MINUTE, UploadError, attachmentPaths, declaredWorkspaceType, storeUpload, WORKSPACE_UPLOAD_TYPES, withAttachments } from '../uploads/uploads.ts';
import { listActions } from '../audit.ts';
import { replyToDecision } from '../workspace-agent/chat-ask.ts';
import { SupervisorAgent } from './agent.ts';
import { runDigest } from './prodwatch-digest.ts';
import type { SupervisorToolContext } from './tools.ts';
import { parseSupervisorHarness, supervisorHarnessStatus, updateSupervisorHarness } from './harness.ts';
import { parseSupervisorSettings, readSupervisorSettings, writeSupervisorSettings } from './store.ts';

/**
 * The Supervisor's routes (docs/API.md "Supervisor"), on the same localhost router as every other: loopback Host,
 * `X-Shephrd: 1` on writes and own-origin only come from `http/guard.ts`, unchanged. Its chat streams as `messages` for pane
 * `agent:supervisor`, its status as `supervisor`. `/supervisor/tools` is the acpx stdio bridge's (workspace-agent/mcp-stdio.ts),
 * the same shape as a Workspace agent's tools route and no more public than it.
 */

/** The upload folder name (`uploads/supervisor/`): the Supervisor is not a Workspace id, so it cannot collide with one. */
const UPLOAD_KEY = 'supervisor';

export function supervisorRouter(fleet: Pick<Fleet, 'state' | 'emit'>, opts: { agent?: SupervisorAgent; pollMs?: number; digestMs?: number; agents?: SupervisorToolContext['agents'] } = {}) {
  const r = express.Router();
  const emit = (ev: ServerEvent) => fleet.emit('event', ev);
  const agent = opts.agent ?? new SupervisorAgent(fleet, emit, opts.agents);
  const limiter = new RateLimiter(UPLOADS_PER_MINUTE, 60_000);

  const tracker = (): TranscriptTracker | null => (agent.state.sessionId ? getTracker(agent.state.sessionId, agent.root) : null);
  const acked = (t: TranscriptTracker) =>
    withAcks(t.messages, { live: { ...agent.state }, sessionTargets: t.sessionTargets, apiErrors: t.apiErrors, label: () => null });

  const content = async (page: { limit: number; before: string | null } | null): Promise<ChannelContent> => {
    const t = tracker();
    if (!t) return { mode: 'transcript', sessionId: agent.state.sessionId ?? '', messages: [], ...(page ? { page: { cursor: null, hasMore: false } } : {}) };
    await t.refresh();
    const messages = acked(t);
    return page ? { mode: 'transcript', sessionId: t.sessionId, ...pageOf(messages, page) } : { mode: 'transcript', sessionId: t.sessionId, messages };
  };

  const response = async (page: { limit: number; before: string | null } | null): Promise<SupervisorResponse> => ({
    agent: { ...agent.state },
    paneId: SUPERVISOR_PANE_ID,
    content: await content(page),
    state: agent.counters(),
    settings: readSupervisorSettings(),
  });

  // The chat streams like a Workspace agent's: new or changed messages from its transcript, as `messages` events.
  const sentAcks = new Map<string, string>();
  let primed: TranscriptTracker | null = null;
  const poll = setInterval(async () => {
    const t = tracker();
    if (!t) return;
    const changed = new Set((await t.refresh().catch(() => [])).map((m) => m.id));
    const messages = acked(t);
    for (const m of messages) {
      if (!m.ack) continue;
      const key = JSON.stringify(m.ack);
      if (sentAcks.get(m.id) !== key) changed.add(m.id);
      sentAcks.set(m.id, key);
    }
    if (primed !== t) {
      primed = t;
      return;
    }
    if (changed.size) emit({ type: 'messages', paneIds: [SUPERVISOR_PANE_ID], sessionId: t.sessionId, messages: messages.filter((m) => changed.has(m.id)) });
  }, opts.pollMs ?? 1500);
  poll.unref();

  // Prod watch's digest: checked hourly (the first check an hour after start, so the fleet has loaded), at most one digest turn a
  // day (prodwatch-digest.ts).
  const digestTimer = setInterval(() => {
    try {
      runDigest(fleet, agent);
    } catch (err) {
      console.error('[supervisor] prodwatch digest:', (err as Error).message);
    }
  }, opts.digestMs ?? 60 * 60_000);
  digestTimer.unref();

  r.get('/supervisor', async (req, res) => {
    res.json(await response(pageQuery(req.query)));
  });

  r.post('/supervisor/messages', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    let images: string[];
    try {
      images = attachmentPaths(UPLOAD_KEY, req.body?.attachments);
    } catch (err) {
      return void res.status(err instanceof UploadError ? err.status : 400).json({ error: (err as Error).message });
    }
    if (req.body?.canvasChips != null) return void res.status(400).json({ error: 'canvasChips are not accepted here: canvases belong to one Workspace' });
    if (!text && !images.length) return void res.status(400).json({ error: 'text is required' });
    const message = withAttachments(text, images);
    // Retry of a message that did go through: answer as sent (http/client-ids.ts).
    const clientId = clientIdOf(req.body);
    const first = claimedAt(SUPERVISOR_PANE_ID, clientId);
    if (first !== null && (agent.state.queued || (await arrived(message, first)))) return void res.json({ ok: true, duplicate: true, agent: { ...agent.state } });
    releaseClientId(SUPERVISOR_PANE_ID, clientId);
    claimClientId(SUPERVISOR_PANE_ID, clientId);
    try {
      agent.send(message, { phone: !!res.locals.device });
      // A quick reply (or a typed choice) answers one of its Needs-you cards: the card goes away (chat-ask.ts).
      replyToDecision(fleet as Fleet, SUPERVISOR_ID, text, SUPERVISOR_PANE_ID);
      res.json({ ok: true, agent: { ...agent.state } });
    } catch (err) {
      releaseClientId(SUPERVISOR_PANE_ID, clientId);
      res.status(409).json({ error: (err as Error).message });
    }
  });

  const arrived = async (message: string, since: number): Promise<boolean> => {
    const t = tracker();
    if (!t) return false;
    await t.refresh().catch(() => []);
    const words = withReply({ id: '', role: 'user', text: message, ts: 0 }).text.trim();
    return t.messages.some((m) => m.role === 'user' && m.ts >= since - 5_000 && m.text.includes(words));
  };

  // Raw bytes with their Content-Type, as `POST /workspaces/:id/uploads` (uploads/uploads.ts), into `uploads/supervisor/`.
  r.post(
    '/supervisor/uploads',
    (req, res, next) => {
      res.setHeader('Connection', 'close');
      if (!declaredWorkspaceType(req.headers['content-type'])) return void res.status(415).json({ error: `Content-Type must be one of ${WORKSPACE_UPLOAD_TYPES.join(', ')}` });
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) return void res.status(413).json({ error: `over ${MAX_UPLOAD_BYTES / 1048576} MB` });
      const device = res.locals.device as LanDevice | undefined;
      if (!limiter.hit(device ? `device:${device.id}` : 'local')) {
        res.setHeader('Retry-After', '60');
        return void res.status(429).json({ error: 'too many uploads; wait a minute' });
      }
      res.removeHeader('Connection');
      next();
    },
    express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    async (req, res) => {
      try {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        res.json(await storeUpload(UPLOAD_KEY, body, declaredWorkspaceType(req.headers['content-type'])!));
      } catch (err) {
        res.status(err instanceof UploadError ? err.status : 500).json({ error: (err as Error).message });
      }
    },
  );

  r.post('/supervisor/interrupt', async (_req, res) => {
    await agent.interrupt();
    res.json({ ok: true });
  });

  r.post('/supervisor/approval', (req, res) => {
    const { approvalId, key } = req.body ?? {};
    if (!agent.answer(String(approvalId), String(key))) return void res.status(409).json({ error: 'that question is no longer open' });
    res.json({ ok: true });
  });

  r.get('/supervisor/settings', (_req, res) => {
    res.json(readSupervisorSettings());
  });

  r.put('/supervisor/settings', (req, res) => {
    const patch = parseSupervisorSettings(req.body);
    if (!patch) return void res.status(400).json({ error: 'expected {mode?: "on"|"read-only"|"off", phoneWrites?: boolean, caps?: {perTurn?, perWorkspacePerHour?, unansweredPerWorkspace?, turnsPerDay?}} with whole numbers' });
    const settings = writeSupervisorSettings(patch);
    // Off ends the running process; the next message is refused until it is turned on again.
    if (settings.mode === 'off') agent.stop();
    emit({ type: 'supervisor', agent: { ...agent.state }, state: agent.counters() });
    res.json(settings);
  });

  // The Supervisor's own driver, harness and model (harness.ts). A change lands at the next turn boundary (`applyConfig`).
  r.get('/supervisor/harness', (_req, res) => {
    res.json(supervisorHarnessStatus());
  });

  r.put('/supervisor/harness', (req, res) => {
    const patch = parseSupervisorHarness(req.body);
    if (!patch) return void res.status(400).json({ error: 'expected {driver?: "sdk"|"acpx"|null, harness?: "claude"|"codex"|"devin"|null, model?: string|null}' });
    try {
      const status = updateSupervisorHarness(patch);
      if (patch.driver !== undefined || patch.harness !== undefined || patch.model !== undefined) agent.applyConfig();
      emit({ type: 'supervisor', agent: { ...agent.state }, state: agent.counters() });
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // The acpx stdio bridge's tools (mcp-stdio.ts with SHEPHRD_TOOLS_PATH=/supervisor/tools).
  r.get('/supervisor/tools', (_req, res) => {
    res.json({ tools: agent.toolList() });
  });

  r.post('/supervisor/tools/call', async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    if (!name) return void res.status(400).json({ error: 'name is required' });
    try {
      res.json({ result: await agent.callTool(name, req.body?.arguments) });
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  /** The Supervisor's write audit (audit.ts `recordAction`): newest first, up to 100 rows. */
  r.get('/supervisor/audit', async (_req, res) => {
    res.json(await listActions(100));
  });

  return Object.assign(r, { agent, stopPolling: () => clearInterval(poll) });
}
