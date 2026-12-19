import { sweepOpen } from '../supervisor/limits.ts';
import { ChipError, hasChips, withCanvasChips } from '../canvases/chips.ts';
import { UploadError, withAttachments } from '../uploads/uploads.ts';
import express, { type Request, type Response } from 'express';
import os from 'node:os';
import { TAB_AGENT_KINDS, type CloseResult, type KnownWorkspaces, type NewTabResult, type ServerEvent, type TabAgentKind, type VerdictName } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { HerdrError, closeTab, createTab, focusAgent, getSnapshot, onUndelivered, readPane, sendKeys, startAgent } from '../herdr/client.ts';
import { promptPane } from '../cloud/prompt.ts';
import { closingScratch } from '../scratch/live.ts';
import { listPosts } from '../feed/store.ts';
import { Pa, PaBusyError } from '../pa/pa.ts';
import { parseSettings } from '../pa/settings.ts';
import { paToolsRouter } from '../pa/tools.ts';
import { PromptParser } from '../prompts/parse.ts';
import { PromptChanged, answerPrompt } from '../prompts/answer.ts';
import { ScreenPromptError, stuckPrompts } from '../prompts/stuck.ts';
import { pendingPrompts } from '../prompts/pending.ts';
import { promptRouter } from '../prompts/routes.ts';
import { secretRequests } from '../secrets/requests.ts';
import { promptApprover } from '../hostcli/approve.ts';
import { hostCliRouter } from '../hostcli/routes.ts';
import { HostCli } from '../hostcli/service.ts';
import { secretNotifier } from '../secrets/notify.ts';
import { secretRouter } from '../secrets/routes.ts';
import { writeBoxEnv } from '../cloud/envwrite.ts';
import { composioRouter } from '../composio/routes.ts';
import { instaboxRouter } from '../cloud/routes.ts';
import { setupRouter } from '../setup/routes.ts';
import { releaseRouter, updateRouter } from '../update/routes.ts';
import { capabilitiesRouter, forwardCapabilities } from '../capabilities/routes.ts';
import { skillsRouter, type SkillsRouterOptions } from '../skills/routes.ts';
import { workspaceSkillsRouter } from '../skills/workspace-routes.ts';
import { taughtSkillsRouter } from '../taught-skills/routes.ts';
import { actionItemsRouter, hiddenFromDevice } from '../action-items/routes.ts';
import { agentInstructionsRouter } from '../agent-instructions/routes.ts';
import { slackSummaryRouter } from '../slack/routes.ts';
import { creditsRouter } from '../credits/routes.ts';
import { checkImages, saveImages } from '../tabs/new-tab.ts';
import { RootError, ghForCaller, openWorkspaceRequest } from '../workspaces/open.ts';
import { which } from '../pa/acpx.ts';
import { startProject } from '../hierarchy/projects.ts';
import { startCloudTab } from '../tabs/cloud-tab.ts';
import { readHarnessSettings } from '../settings.ts';
import { Interviews } from '../alignment/interview.ts';
import { Scheduler } from '../calendar/scheduler.ts';
import { shephrdRouter } from './shephrd-routes.ts';
import { mcpRouter } from './mcp-routes.ts';
import { artifactRouter } from '../artifacts/routes.ts';
import { CANVAS_JSON_LIMIT, canvasRouter } from '../canvases/routes.ts';
import { figmaRouter } from '../figma/routes.ts';
import { figmaMcpRouter } from '../figma/tools.ts';
import { canvasMcpRouter } from '../canvases/mcp-routes.ts';
import { workspaceAgentRouter } from '../workspace-agent/routes.ts';
import { recordDecision } from '../workspace-agent/chat-ask.ts';
import { agentPane } from '../workspace-agent/routes.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { pendingChat } from '../workspace-agent/chat-cards.ts';
import { onNomacCapEvent, wireNomacCapCard } from '../cloud/nomac-cap-card.ts';
import { mountProdwatchConnect } from '../prodwatch/connect-route.ts';
import { prodwatchSettingsRouter } from '../prodwatch/settings-route.ts';
import { supervisorRouter } from '../supervisor/routes.ts';
import { prodwatchRouter } from '../prodwatch/routes.ts';
import { anomalyRouter } from '../prodwatch/anomaly-routes.ts';
import { livePipeline } from '../prodwatch/pipeline-wire.ts';
import { supervisorLink } from '../workspace-agent/card-reply.ts';
import { safeReplyReport } from '../supervisor/reply.ts';
import { playbookRouter } from '../playbook/routes.ts';
import { logoRouter } from '../workspaces/logo-routes.ts';
import { runnerPinRouter } from '../workspaces/runner-pin-routes.ts';
import { fleetHost, githubRouter } from '../github/routes.ts';
import { mediaRouter } from '../media/media.ts';
import { messageLead, sessionChatRouter } from './session-chat.ts';
import { uploadsRouter } from '../uploads/uploads.ts';
import { markActed } from '../workspace-agent/phase.ts';
import { replyToDecision } from '../workspace-agent/chat-ask.ts';
import { CorrectionError, VERDICTS } from '../triage/status-check.ts';
import { redactJsonBodies, sseFrame } from './redact-out.ts';
import { devLogRouter } from '../devlog/routes.ts';
import { claimClientId, clientIdOf, releaseClientId } from './client-ids.ts';
import { logSendFailure, requestLog } from '../devlog/request-log.ts';
import { cloud, cloudActed, cloudLinkOf, reconnectBeforeInput, reconnectMirror } from '../cloud/session.ts';
import { ReattachError } from '../cloud/reattach.ts';
import { pageOf, pageQuery } from '../transcripts/page.ts';
import { stats } from '../transcripts/stats.ts';
import { serverIdentity, serverRoute } from '../server-info.ts';
import { migrationRouter } from '../machine-move/routes.ts';
import { loadGuard, localSlots, userLimit } from '../system/live.ts';
import { systemRouter } from '../system/routes.ts';
import { machinesRouter } from '../machines/routes.ts';
import { terminalRouter } from '../terminal/routes.ts';
import { takeoverRouter } from '../takeover/routes.ts';

/** Keys the UI may send to a blocked agent (approval menus, interrupts). */
/** Harnesses a tab opened from the app can start. */
const TAB_KINDS = TAB_AGENT_KINDS;

const ALLOWED_KEYS = new Set(['enter', 'esc', 'tab', 'up', 'down', 'left', 'right', 'ctrl+c', 'shift+tab', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'y', 'n']);

function fail(res: Response, err: unknown) {
  const status = err instanceof HerdrError && err.code === 'socket' ? 503 : 500;
  res.status(status).json({ error: (err as Error).message, code: (err as HerdrError).code });
}

export function apiRouter(fleet: Fleet, skills: Pick<SkillsRouterOptions, 'service' | 'updates'> = {}) {
  const r = express.Router();
  /** You sent a Project or Session something: it's its turn now (workspace-agent/phase.ts). */
  const actedOn = (paneId: string) => {
    const o = fleet.orchestratorOf(paneId);
    if (o) markActed(o.id);
  };
  r.use(requestLog);
  // A new tab's first Message can carry images (base64, up to 8 × 10 MB); every other body stays small.
  r.use('/workspaces/:id/tabs', express.json({ limit: '110mb' }));
  // An artifact published inline (`content`) can be a whole page with its images in it.
  r.use('/mcp/artifacts', express.json({ limit: '26mb' }));
  // A canvas scene is JSON up to SHEPHRD_CANVAS_MAX_SCENE_BYTES.
  r.use('/workspaces/:id/canvases', express.json({ limit: CANVAS_JSON_LIMIT }));
  r.use(express.json({ limit: '256kb' }));
  // Render-side redaction: every JSON body this router sends (to the Mac app, and to paired phones through lan/app.ts)
  // is redacted again, whatever store or transcript it came from.
  r.use(redactJsonBodies);
  // Dev mode: a request id on every call, failures logged (devlog/), and the server log for a full-scope device (devlog/routes.ts).
  r.use(devLogRouter());
  const pa = new Pa((ev) => fleet.emit('event', ev), fleet);
  const prompts = new PromptParser((paneId) => fleet.agentExited?.(paneId) ?? Promise.resolve(false));

  r.get('/state', (_req, res) => {
    res.json(fleet.state);
  });

  // Which server this is (`ServerInfo`): a stable id from <dataDir>/server-id, name, host, versions. Also on the LAN
  // (both scopes). Made here, at startup, so the background `herdr --version` has answered by the first request.
  r.get('/server', serverRoute(serverIdentity()));

  // Server-Sent Events: state snapshots, new transcript messages, feed posts.
  r.get('/events', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const device = res.locals.device as { scope?: string } | undefined;
    const send = (ev: ServerEvent) => {
      if (!hiddenFromDevice(ev, device)) res.write(sseFrame(ev));
    };
    send({ type: 'state', state: fleet.state });
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    fleet.on('event', send);
    req.on('close', () => {
      clearInterval(ping);
      fleet.off('event', send);
    });
  });

  /** The app was opened: sync every Workspace's checkout with its remote and re-profile what moved (throttled). */
  r.post('/workspaces/refresh', (_req, res) => {
    fleet.refreshWorkspaces();
    res.json({ ok: true });
  });

  /** Repos that had a Workspace and could be reopened (`KnownWorkspaces`). Also served to paired phones. */
  r.get('/workspaces/known', (_req, res) => {
    const body: KnownWorkspaces = { known: fleet.knownWorkspaces(), home: os.homedir() };
    res.json(body);
  });

  /**
   * `OpenWorkspaceRequest` → `OpenWorkspaceResult`: opens a herdr workspace on an existing git repo inside home
   * (workspaces/open.ts `checkRoot`; 400/403/404/409/422 with `{error}`, 409 adds the open `workspaceId`). Also served
   * to paired phones, which is why the path is checked so strictly. A pasted github.com HTTPS URL clones with the `gh`
   * login, except for a phone-scope device (`ghForCaller`).
   */
  r.post('/workspaces', async (req, res) => {
    try {
      // The gh login is for the Mac and full-scope devices only: a phone-scope device's URL clone stays anonymous.
      const gh = ghForCaller(res.locals.device as { scope?: string } | undefined, () => which('gh'));
      res.json(await openWorkspaceRequest(req.body, (root, opts) => fleet.openWorkspace(root, opts), undefined, gh, fleet.state.workspaces));
    } catch (err) {
      if (err instanceof RootError) return void res.status(err.status).json({ error: err.message, workspaceId: err.workspaceId, code: err.code });
      fail(res, err);
    }
  });

  /**
   * Removes a Workspace from the list for good: recorded by repo, so it does not come back while herdr still has a
   * workspace on that repo. Closes no herdr workspace or pane. 404 for an unknown Workspace. Not on the phone's allowlist.
   */
  r.delete('/workspaces/:id', async (req, res) => {
    try {
      if (!(await fleet.removeWorkspace(req.params.id))) return void res.status(404).json({ error: 'workspace not found' });
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  // A Workspace's logo and "Refetch logo" (`workspaces/logo-routes.ts`).
  r.use(logoRouter(fleet));
  // Where a Workspace's new Sessions run: auto / this machine / Instabox (`workspaces/runner-pin-routes.ts`).
  r.use(runnerPinRouter(fleet));
  // "Add a Workspace from GitHub": owners, repos, clone + open (`github/routes.ts`). Not on the phone's
  // allowlist; full-scope devices can use them.
  r.use(githubRouter(fleetHost(fleet)));
  // QA media on cards and in chat: image/video files under the data dir or a /tmp/claude-* scratch dir, and images under
  // the Session worktree and screenshot roots, only (media.ts).
  r.use(mediaRouter());
  // A Session's own chat (the todo list opens it): read and message its Lead, read a closed one (session-chat.ts).
  r.use(sessionChatRouter(fleet));
  // Images attached to a chat message (raw bytes, cleaned and stored under <dataDir>/uploads; uploads.ts).
  r.use(uploadsRouter(fleet));
  // Moving Workspaces between machines. Not on the phone's allowlist; full-scope devices can use it (machine-move/).
  r.use(migrationRouter(fleet));

  r.get('/agents/:paneId/content', async (req, res) => {
    try {
      const content = await fleet.content(req.params.paneId);
      if (!content) return void res.status(404).json({ error: 'agent not found' });
      const page = pageQuery(req.query);
      if (page && content.mode === 'transcript') return void res.json({ ...content, ...pageOf(content.messages, page) });
      res.json(content);
    } catch (err) {
      fail(res, err);
    }
  });

  /** How chats were read since the server started: transcript polls, screen reads, fallbacks by reason and pane. */
  r.get('/stats/transcripts', (_req, res) => {
    res.json(stats.snapshot());
  });

  r.get('/agents/:paneId/screen', async (req, res) => {
    try {
      res.json({ text: await readPane(req.params.paneId, Number(req.query.lines ?? 120)) });
    } catch (err) {
      fail(res, err);
    }
  });

  /** The choice a blocked agent is waiting on, parsed through acpx (`PanePrompt`). Poll it: `parsing` until done. */
  r.get('/agents/:paneId/prompt', async (req, res) => {
    const agent = fleet.channel(req.params.paneId);
    if (!agent) return void res.status(404).json({ error: 'agent not found' });
    if (agent.status !== 'blocked') {
      prompts.forget(req.params.paneId);
      return void res.json({ status: 'ready', prompt: null });
    }
    try {
      res.json(await prompts.prompt(req.params.paneId));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/agents/:paneId/prompt', async (req, res) => {
    let text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text && !hasChips(req.body?.canvasChips)) return void res.status(400).json({ error: 'text is required' });
    // Workers (stamped panes) can be messaged too: "@ a todo to talk to the subagent working on it".
    if (!fleet.channel(req.params.paneId) && !fleet.herdrAgent(req.params.paneId)) return void res.status(404).json({ error: 'agent not found' });
    // Canvas chips (canvases/chips.ts) for a Project's Lead: the Workspace's own canvases; their fenced data follows the text and
    // their pictures go as attachment paths, as on /sessions/:id/messages.
    if (hasChips(req.body?.canvasChips)) {
      const o = fleet.orchestratorOf(req.params.paneId);
      if (!o) return void res.status(400).json({ error: 'canvasChips go to a Workspace agent or a Project, not to this agent' });
      try {
        const chips = await withCanvasChips(o.workspaceId, text, req.body.canvasChips);
        text = withAttachments(chips.text, chips.images);
      } catch (err) {
        return void res.status(err instanceof ChipError || err instanceof UploadError ? err.status : 500).json({ error: (err as Error).message });
      }
    }
    // A Retry of a message that did go through is not typed twice (client-ids.ts).
    const clientId = clientIdOf(req.body);
    const scope = `pane:${req.params.paneId}`;
    if (!claimClientId(scope, clientId)) return void res.json({ ok: true, duplicate: true });
    try {
      const delivery = await promptPane(req.params.paneId, text);
      // A reply to a herdr Workspace agent or a Session can answer a decision it asked (chat-ask.ts).
      const lead = fleet.orchestratorOf(req.params.paneId);
      // Typed into a Session's own Lead (not a herdr Workspace agent tab, not a Worker): any reply answers its decision.
      if (lead) replyToDecision(fleet, lead.workspaceId, text, req.params.paneId, lead.level === 'project' && lead.leadPaneId === req.params.paneId);
      actedOn(req.params.paneId);
      cloudActed(req.params.paneId);
      res.json({ ok: true, delivery });
    } catch (err) {
      releaseClientId(scope, clientId);
      logSendFailure(`pane ${req.params.paneId}`, (err as Error).message);
      fail(res, err);
    }
  });

  /**
   * Reattach a cloud Session's mirror tab whose connection to its box dropped (`cloud/reattach.ts` `reconnect`): the
   * card's Reconnect. Types only the fixed attach line for the pane's own box, only into the pane's bare shell, and only
   * when the box is running. `?fresh=1` is Reset tab: the pane's screen is cleared first (`link.canReset`). → `{ok,
   * already}` only once the line ran; 404 not a mirror tab, 409 with what to do instead (also when nothing could be
   * typed), 502 Instabox unreachable.
   */
  const reconnect = async (paneId: string, res: Response, fresh = false) => {
    try {
      const out = await reconnectMirror(paneId, { fresh });
      actedOn(paneId);
      fleet.refreshNow?.();
      res.json(out);
    } catch (err) {
      if (err instanceof ReattachError) return void res.status(err.status).json({ error: err.message });
      fail(res, err);
    }
  };
  r.post('/agents/:paneId/reconnect', (req, res) => void reconnect(req.params.paneId, res, req.query.fresh === '1'));

  /**
   * Answer a blocked agent's prompt: `{optionIndex}` or `{text}`, with `expect` = the question the app showed.
   * Moves the cursor with arrows and presses Enter (prompts/answer.ts). 409 when the prompt changed.
   * A cloud Session's pane is answered in its box (cloud/box-terminal.ts), whether or not its mirror tab is attached, and
   * never by typing into the tab; 409 only when the box can't be reached or Claude Code isn't running in it. Reconnecting
   * the tab is `POST /agents/:paneId/reconnect`: option 0 is the prompt's own first option, never a Reconnect.
   */
  r.post('/agents/:paneId/prompt/answer', async (req, res) => {
    const { optionIndex, text, expect } = req.body ?? {};
    try {
      const out = await answerPrompt(prompts, req.params.paneId, { optionIndex, text, expect });
      actedOn(req.params.paneId);
      res.json(out);
    } catch (err) {
      if (err instanceof PromptChanged) return void res.status(409).json({ error: err.message });
      fail(res, err);
    }
  });

  /**
   * Answer a terminal prompt a stuck agent is waiting on (`ScreenPrompt`, prompts/stuck.ts), by its id: `{option}` (0-based)
   * or `{text}` → `ScreenPromptAnswerResult`. Only a prompt Shephrd put on a card (a Workspace's Lead or Worker, an
   * idea's agent) has an id here. 409 when it is gone or changed on screen, 400 for an answer that doesn't fit it.
   * Also on the LAN allowlist, exact: it types only that prompt's own answer into that prompt's pane.
   */
  r.post('/screen-prompts/:id/answer', async (req, res) => {
    const body = req.body ?? {};
    const answer = { ...(typeof body.option === 'number' ? { option: body.option } : {}), ...(typeof body.text === 'string' ? { text: body.text.slice(0, 4000) } : {}) };
    if (answer.option === undefined && answer.text === undefined) return void res.status(400).json({ error: 'send option (a number) or text' });
    const p = stuckPrompts.get(req.params.id);
    try {
      const out = await stuckPrompts.answer(req.params.id, answer);
      if (p) actedOn(p.paneId);
      fleet.refreshNow?.();
      res.json(out);
    } catch (err) {
      if (err instanceof ScreenPromptError) return void res.status(err.status).json({ error: err.message });
      fail(res, err);
    }
  });

  r.post('/agents/:paneId/keys', async (req, res) => {
    const keys: unknown = req.body?.keys;
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => typeof k === 'string' && ALLOWED_KEYS.has(k))) {
      return void res.status(400).json({ error: `keys must be a subset of ${[...ALLOWED_KEYS].join(', ')}` });
    }
    // A dropped mirror tab shows this Mac's shell: keys meant for the agent must not land there. They wait for the tab to
    // be put back (up to 20 s); if it can't be, they are refused.
    const link = cloudLinkOf(req.params.paneId);
    if (link && !(await reconnectBeforeInput(req.params.paneId, 20_000))) return void res.status(409).json({ error: link.detail });
    try {
      await sendKeys(req.params.paneId, keys as string[]);
      actedOn(req.params.paneId);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/agents/:paneId/focus', async (req, res) => {
    try {
      await focusAgent(req.params.paneId);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{checkId, verdict}`: the Verdict chip's "wrong" control. Logs the correction and returns the updated Verdict. */
  r.post('/orchestrators/:id/verdict/correction', (req, res) => {
    const checkId = typeof req.body?.checkId === 'string' ? req.body.checkId : '';
    const verdict = req.body?.verdict as VerdictName;
    if (!checkId || !VERDICTS.includes(verdict)) {
      return void res.status(400).json({ error: `expected {checkId, verdict: ${VERDICTS.join(' | ')}}` });
    }
    try {
      res.json(fleet.statusChecks.correct(req.params.id, checkId, verdict));
    } catch (err) {
      res.status(err instanceof CorrectionError ? 409 : 500).json({ error: (err as Error).message });
    }
  });

  /**
   * `{text}`: a Message from the Group chat's `@name` straight to the Orchestrator's Lead agent, bypassing the PA. The
   * web resolves `@name` to the tab id; it's logged in the Group chat as yours, so the conversation there reads whole.
   */
  r.post('/orchestrators/:id/message', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return void res.status(400).json({ error: 'text is required' });
    const o = fleet.state.workspaces.flatMap((w) => w.orchestrators).find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Orchestrator not found' });
    try {
      await messageLead(fleet, o, text);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * `{kind, prompt, images?}` → `NewTabResult`: a new herdr tab in the Workspace's root, labelled from `prompt`, with an
   * agent started in it (it is an Orchestrator once herdr detects the agent). `prompt` is sent as its first Message,
   * with the saved images' paths after it. The agent gets a name no other agent has, since herdr refuses a taken one.
   * The tab is closed again if the agent fails to start, so no bare shell tab is left behind.
   */
  r.post('/workspaces/:id/tabs', async (req, res) => {
    const ws = fleet.state.workspaces.find((w) => w.id === req.params.id);
    if (!ws) return void res.status(404).json({ error: 'Workspace not found' });
    const cloudRunner = req.body?.runner === 'cloud';
    if (req.body?.runner !== undefined && req.body.runner !== 'cloud' && req.body.runner !== 'local') return void res.status(400).json({ error: "runner must be 'cloud' or 'local'" });
    const kind = (req.body?.kind ?? (cloudRunner ? 'claude' : readHarnessSettings().orchestrator)) as TabAgentKind;
    if (cloudRunner && kind !== 'claude') return void res.status(400).json({ error: 'An Instabox Session runs Claude Code only.' });
    if (!TAB_KINDS.includes(kind)) return void res.status(400).json({ error: `kind must be one of ${TAB_KINDS.join(', ')}` });
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return void res.status(400).json({ error: 'prompt is required' });
    let images;
    try {
      images = checkImages(req.body?.images);
    } catch (err) {
      return void res.status(400).json({ error: (err as Error).message });
    }
    if (cloudRunner) {
      const out = await startCloudTab(ws, prompt);
      return void res.status(out.status).json(out.body);
    }
    try {
      const imagePaths = await saveImages(images);
      // startProject closes the tab again if the agent fails to start.
      const result: NewTabResult = await startProject(ws, kind, prompt, imagePaths);
      res.json(result);
    } catch (err) {
      fail(res, err);
    }
  });

  /** The Close check alone (`CloseCheck`), closing nothing. */
  r.get('/orchestrators/:id/close-check', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Orchestrator not found' });
    try {
      res.json(await fleet.closeCheck(o));
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * `{force?}` → `CloseResult`. Without `force`, the Close check runs first (`tabs/close-check.ts`) and any `warn`
   * finding pauses the close: `{closed: false, check}`, nothing closed. `force` closes without checking.
   */
  r.post('/orchestrators/:id/close', async (req, res) => {
    const o = fleet.orchestrators().find((x) => x.id === req.params.id);
    if (!o) return void res.status(404).json({ error: 'Orchestrator not found' });
    try {
      const check = req.body?.force === true ? null : await fleet.closeCheck(o);
      if (check?.findings.some((f) => f.severity === 'warn')) {
        const paused: CloseResult = { closed: false, check };
        return void res.json(paused);
      }
      const freeScratch = closingScratch(fleet, { tab: o.id });
      await closeTab(o.id);
      freeScratch();
      const closed: CloseResult = { closed: true, check };
      res.json(closed);
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/workspaces/:id/feed', (req, res) => {
    const before = req.query.before ? Number(req.query.before) : undefined;
    res.json(listPosts(req.params.id, before));
  });

  // ---- PA: one global chat, reachable from any Workspace ----------------------

  r.get('/pa', (_req, res) => {
    res.json(pa.chat());
  });

  /**
   * `{text, workspaceId?, via?}` → the stored user message. The reply streams over SSE. `via: 'group-chat'` when it was
   * typed in that Workspace's Group chat. Turns queue while the PA is busy; nothing is dropped.
   */
  r.post('/pa/messages', (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return void res.status(400).json({ error: 'text is required' });
    const workspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : null;
    const ws = fleet.state.workspaces.find((w) => w.id === workspaceId) ?? null;
    const via = req.body?.via === 'group-chat' && ws ? 'group-chat' : undefined;
    res.json(pa.send(text, ws, 'prompted', via));
  });

  /** `PaSettings` → the new `PaStatus`. 409 while a turn is in flight or queued. */
  r.put('/pa/settings', (req, res) => {
    const settings = parseSettings(req.body);
    if (!settings) return void res.status(400).json({ error: 'expected {agent: "claude" | "codex" | null, model: string | null}' });
    try {
      res.json(pa.setSettings(settings));
    } catch (err) {
      res.status(err instanceof PaBusyError ? 409 : 500).json({ error: (err as Error).message });
    }
  });

  // Shephrd's tools, called by the PA through its MCP server (pa/mcp.ts).
  r.use('/pa/tools', paToolsRouter(fleet, () => pa.origin()));

  // Shephrd's hierarchy, calendar and voice interviews (app), and the supervisor tools (shephrd MCP server).
  const emit = (ev: ServerEvent) => fleet.emit('event', ev);
  const interviews = new Interviews(emit);
  const scheduler = new Scheduler(fleet, interviews, emit);
  scheduler.start();
  // The headless Workspace agent, ledger, recall and the "Needs you" feed (workspace-agent/).
  // Prompts captured by the plugin's hooks, answered from the app without keys (prompts/pending.ts).
  r.use(promptRouter(fleet, pendingPrompts));
  // `request_secret`: an agent asks for an API key, the user pastes it on a card, it goes into an env file (secrets/).
  r.use(secretRouter(fleet, secretRequests));
  // `host_cli`: a cloud Session's box borrows the server's logged-in railway / vercel / gh, allowlisted (hostcli/).
  r.use(hostCliRouter(fleet, new HostCli({ approve: promptApprover(pendingPrompts) })));
  // Composio: settings, connect links, and the MCP proxy agents use (composio/).
  r.use(composioRouter(fleet, pendingPrompts));
  // Settings → Instabox: sign-in, the Secrets boxes use, and whether the orchestrator's Sessions run in one (cloud/).
  r.use(instaboxRouter(fleet));
  // Server setup: is gh and a harness installed and signed in here, and the buttons that make it so (setup/).
  r.use(setupRouter());
  // Updates: how far this server and the Mac app are behind main, and applying it (update/).
  r.use(updateRouter());
  // The Mac app's own updates are GitHub Releases: metadata and signed download addresses, never the token.
  r.use(releaseRouter());
  // Agent tools: the MCP/skill inventory, each Workspace's policy, what each agent has, the skills link (capabilities/).
  // Mounted here at `/api`, never under `/mcp`: an agent's supervisor tools must not reach the policy write.
  r.use(capabilitiesRouter(fleet));
  // Skills (skills/): a Workspace's project skills and the registry skills it sees. `/api` only, never `/mcp`.
  r.use(workspaceSkillsRouter(fleet));
  r.use(taughtSkillsRouter(fleet));
  // What a Workspace's agents are told and can use, read-only (agent-instructions/).
  r.use(agentInstructionsRouter(fleet));
  // An agent's capabilities changed (status.ts): out over SSE as a `capabilities` event, like every ServerEvent.
  forwardCapabilities(emit);
  // Skills: the registry (import → review → enable), the content store, the harness folders (skills/). Never under `/mcp`.
  r.use(skillsRouter(fleet, { emit, ...skills }));
  r.use(slackSummaryRouter(fleet));
  r.use(actionItemsRouter(fleet));
  r.use(creditsRouter());
  // The load guard (system/): `GET /system/load`, Pause all / Resume all, the app's thermal relay, the `system` cards.
  // Before the Workspace agent router: it takes `POST /attention/dismiss` for `system:` ids and passes the rest on.
  r.use(systemRouter(loadGuard, localSlots, userLimit));
  // The Machines page (machines/): this server, paired devices, cloud boxes and NoMac in one read-only list.
  r.use(machinesRouter(fleet));
  const workspaceAgents = workspaceAgentRouter(fleet, prompts);
  r.use(workspaceAgents);
  // A secret answered after its agent stopped waiting: tell the agent (secrets/notify.ts), and write into a cloud box when its call handler is gone.
  // A first Message (`deliverWhenReady`) that never got through, or wasn't seen picked up: the Workspace agent is told.
  onUndelivered((paneId, reason) => {
    const o = fleet.orchestratorOf(paneId);
    if (!o) return console.error(`[deliver] ${paneId}: ${reason}`);
    const who = o.leadPaneId === paneId ? o.name : `a Worker of ${o.name} (${paneId})`;
    workspaceAgents.agents.get(o.workspaceId).report(`${who}: ${reason}.`);
  });
  secretRequests.notify = secretNotifier({ report: (ws, text) => workspaceAgents.agents.get(ws).report(text), prompt: async (pane, text) => void (await promptPane(pane, text)) });
  secretRequests.boxWriterFor = (boxId) => (name, value) => writeBoxEnv(cloud().boxes.provider, boxId, name, value);
  // The Supervisor (supervisor/): one headless agent above every Workspace agent; its own tables, never `workspace_agents`.
  const supervisor = supervisorRouter(fleet, { agents: workspaceAgents.agents });
  // A Workspace agent's reply to a Supervisor instruction goes back as `[report] <Workspace> replied: …` (workspace-agent/agent.ts `instruct`).
  workspaceAgents.agents.onSupervisorReply = (reply) => supervisor.agent.replied(reply, safeReplyReport(fleet, reply));
  // After a restart no reply can come for an instruction the new agents know nothing about: none counts as unanswered (supervisor/limits.ts).
  sweepOpen((ws, requestId) => workspaceAgents.agents.get(ws).instructionPending(requestId));
  // Typed replies on a Needs-you card land in its chat; button picks are reported to it (workspace-agent/card-reply.ts).
  supervisorLink.deliver = (message) => supervisor.agent.send(message);
  supervisorLink.report = (message) => supervisor.agent.report(message);
  r.use(supervisor);
  // Prod watch's settings write (prodwatch/settings-route.ts): Mac only, like the Supervisor's.
  r.use(prodwatchSettingsRouter({ emit: (ev) => fleet.emit('event', ev) }));
  // NoMac's cap decision card (cloud/nomac-cap-card.ts): a pick of "Raise" lifts today's cap and re-grants the waiting boxes.
  wireNomacCapCard({
    workspaceId: () => fleet.state.workspaces[0]?.id ?? null,
    raise: (workspaceId, body) => recordDecision(fleet, workspaceId, body, agentPane(workspaceId), { fresh: true }),
    pending: (id) => { const q = getRequest(id); return !!q && pendingChat(q); },
  });
  fleet.on('event', (ev) => {
    if (ev.type === 'request') void onNomacCapEvent(ev.request.id, ev.request.chat);
  });
  const prodwatchConnect = mountProdwatchConnect(fleet);
  r.use(prodwatchConnect);
  // Prod watch (prodwatch/): the scanner's 60 s tick and `GET /prodwatch`; read-only, its own tables.
  // Its pipeline (research brief, card, anomaly actions): mode `on` only; detect-only spawns nothing.
  const prodwatchPipeline = livePipeline(fleet, workspaceAgents.agents);
  r.use(prodwatchRouter(fleet, { pipeline: prodwatchPipeline, raiseCards: (id) => prodwatchConnect.connector.raiseCards(id) }));
  r.use(anomalyRouter(prodwatchPipeline));
  r.use(playbookRouter(fleet));
  r.use(shephrdRouter(fleet, interviews, scheduler));
  r.use(artifactRouter(fleet));
  // Design canvases (canvases/): per-Workspace versioned scenes, their own larger body limits on the routes.
  r.use(canvasRouter(fleet));
  r.use(canvasMcpRouter(fleet));
  // Figma connection (figma/): status and link parsing; the client is the only code that holds the token.
  r.use(figmaRouter(fleet));
  r.use(figmaMcpRouter(fleet));
  // Shells on this machine: a Workspace's Terminal tab in the Mac app (terminal/routes.ts). Full-scope devices only over the LAN.
  r.use(terminalRouter(fleet));
  // Take over a Session's real terminal (takeover/routes.ts): the app only (agents refused), full scope over the LAN.
  r.use(takeoverRouter({ acted: actedOn }));
  r.use('/mcp', mcpRouter(fleet, interviews, scheduler));

  r.post('/pa/cancel', async (_req, res) => {
    try {
      await pa.cancel();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  return r;
}
