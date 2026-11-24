/**
 * `npm run qa:prompts -w @shephrd/server`: a stand-in Shephrd for trying hook-held prompts (prompts/pending.ts) end to
 * end without touching herdr or the live server. One fake Workspace holds one Session, whose Lead pane is `QA_PANE`
 * (default `qa:lead`). The real prompt routes, the real `PendingPrompts` and the real LAN listener (phone access, on by
 * default) are behind it.
 *
 * Then run a real Claude Code with the plugin's prompt hook pointed at it:
 *   HERDR_PANE_ID=qa:lead SHEPHRD_PORT=4860 claude --session-id <uuid> --settings <hooks.json with prompt.mjs>
 * Any AskUserQuestion or permission prompt it hits then shows up:
 * - on the Mac app (`SHEPHRD_PORT=4860`), as a Needs-you card and in the Session's chat;
 * - on a phone paired through the printed link, in its inbox and on the Session page.
 * Answer it there, and Claude Code continues with that answer. The Session's chat is `QA_SESSION`'s transcript.
 *
 * Env: QA_PORT (4860), SHEPHRD_LAN_PORT (4861), QA_PANE, QA_SESSION (the Claude session id), QA_CWD (its cwd).
 * Writes only to `SHEPHRD_DATA_DIR` (default: a new temp dir). Nothing here reaches herdr.
 */
import { mkdtempSync } from 'node:fs';
import type { AttentionItem, FleetState, Orchestrator, ServerEvent } from '@shephrd/shared';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.env.QA_PORT ?? 4860);
process.env.SHEPHRD_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'shephrd-qa-prompts-'));
process.env.SHEPHRD_LAN_PORT ??= '4861';
process.env.SHEPHRD_LAN ??= '1';

const express = (await import('express')).default;
const { localOnly } = await import('../src/http/guard.ts');
const { redactJsonBodies, sseFrame } = await import('../src/http/redact-out.ts');
const { PendingPrompts, promptCard } = await import('../src/prompts/pending.ts');
const { promptRouter } = await import('../src/prompts/routes.ts');
const { LanListener } = await import('../src/lan/listener.ts');
const { lanRouter } = await import('../src/lan/routes.ts');
const { db } = await import('../src/store/db.ts');
const { getTracker } = await import('../src/transcripts/claude.ts');

const PANE = process.env.QA_PANE ?? 'qa:lead';
const SESSION = process.env.QA_SESSION ?? null;
const CWD = process.env.QA_CWD ?? process.cwd();
const WS = 'wQA';
const now = Date.now();
const tally = { total: 0, working: 0, blocked: 0 };

const orch = {
  id: `${WS}:t1`,
  workspaceId: WS,
  name: 'Create APNs key (computer use)',
  leadPaneId: PANE,
  agents: [{ paneId: PANE, tabId: `${WS}:t1`, workspaceId: WS, kind: 'claude', name: 'claude', topic: null, status: 'working', cwd: CWD, sessionId: SESSION, hasTranscript: !!SESSION, lastActivityAt: now, handle: 'claude' }],
  status: 'working',
  lastActivityAt: now,
  spawnCount: { planners: { ...tally, inProcess: 0 }, tasks: tally },
  spawned: [],
  needsYou: false,
  level: 'project',
  plan: null,
  phase: 'working',
  session: { herdrWorkspaceId: WS, branch: 'feat/create-apns-key-qa', path: CWD, requestId: null, inTab: true, kind: 'feature', outcome: 'pr' },
  pendingPrompt: null,
} as unknown as Orchestrator;

const state = {
  herdrConnected: true,
  herdrVersion: 'qa',
  updatedAt: now,
  workspaces: [
    {
      id: WS,
      name: 'shephrd',
      root: CWD,
      orchestrators: [orch],
      workspaceAgentId: null,
      workspaceAgent: { workspaceId: WS, sessionId: null, status: 'off', approval: null, queued: 0, error: null, lastActivityAt: null },
      closedSessions: [],
      scheduled: { reminders: [], routines: [] },
      unattributed: { unstamped: tally, parentGone: tally },
    },
  ],
} as unknown as FleetState;

const listeners = new Set<(ev: ServerEvent) => void>();
const emit = (ev: ServerEvent) => listeners.forEach((l) => l(ev));
const items = (): AttentionItem[] => [promptCard(WS, orch)].filter((x): x is AttentionItem => !!x);

const pending = new PendingPrompts();
const fleet = {
  refreshNow() {
    orch.pendingPrompt = pending.forPanes([PANE]);
    orch.needsYou = !!orch.pendingPrompt;
    orch.phase = orch.needsYou ? 'needs-you' : 'working';
    orch.agents[0]!.status = orch.needsYou ? 'blocked' : 'working';
    orch.status = orch.agents[0]!.status;
    state.updatedAt = Date.now();
    emit({ type: 'state', state });
    emit({ type: 'attention', workspaceId: WS, items: items() });
    console.log(orch.pendingPrompt ? `[qa] waiting: ${orch.pendingPrompt.kind} · ${orch.pendingPrompt.title} · ${orch.pendingPrompt.body}` : '[qa] nothing waiting');
  },
  orchestratorOf: (pane: string) => (pane === PANE ? orch : undefined),
  pendingPrompt: null,
};

const api = express.Router();
api.use(express.json({ limit: '256kb' }));
api.use(redactJsonBodies);
api.use(promptRouter(fleet as never, pending));
api.get('/state', (_req, res) => void res.json(state));
api.get('/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = (ev: ServerEvent) => res.write(sseFrame(ev));
  send({ type: 'state', state });
  listeners.add(send);
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => {
    clearInterval(ping);
    listeners.delete(send);
  });
});
api.get('/workspaces/:id/attention', (req, res) => void res.json(req.params.id === WS ? items() : []));
api.get('/agents/:paneId/content', async (req, res) => {
  if (req.params.paneId !== PANE) return void res.status(404).json({ error: 'agent not found' });
  const t = SESSION ? getTracker(SESSION, CWD) : null;
  if (t) await t.refresh();
  res.json({ mode: 'transcript', sessionId: SESSION ?? 'qa', messages: t?.messages ?? [] });
});
api.get('/standups', (_req, res) => void res.json([]));
api.get('/workspaces/known', (_req, res) => void res.json({ known: [], home: os.homedir() }));
api.get('/workspaces/:id/agent', (req, res) =>
  void res.json({ agent: state.workspaces[0]!.workspaceAgent, paneId: `agent:${WS}`, content: { mode: 'transcript', sessionId: 'qa', messages: [] } }),
);
api.get('/artifacts', (_req, res) => void res.json([]));
api.get('/audit', (_req, res) => void res.json({ ok: true, missing: [], notes: [] }));

const lan = new LanListener({ api, db, dir: path.join(process.env.SHEPHRD_DATA_DIR!, 'lan'), localPort: port });
await lan.init();
const app = express();
app.use(localOnly);
// Phone access management, as on the real server: `curl -XPOST -H 'X-Shephrd: 1' …/api/lan/pairing` for a new code.
app.use('/api/lan', lanRouter(lan));
app.use('/api', api);
app.listen(port, '127.0.0.1', async () => {
  console.log(`[qa] stand-in Shephrd on http://127.0.0.1:${port} · data ${process.env.SHEPHRD_DATA_DIR} · pane ${PANE}`);
  try {
    lan.startPairing();
    console.log(`[qa] pair a phone: ${lan.status().pairing?.link}`);
  } catch (err) {
    console.log(`[qa] phone access off: ${(err as Error).message}`);
  }
});
