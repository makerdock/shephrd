/**
 * `npm run qa:secrets -w @shephrd/server`: a stand-in Shephrd for trying `request_secret` (secrets/) end to end without
 * touching herdr or the live server. One fake Workspace holds one Session, whose Lead pane is `QA_PANE` (default
 * `qa:lead`) and whose worktree is `QA_CWD` (default: a new temp git repo with `.env` gitignored). The real secret
 * routes, the real `SecretRequests` and the real LAN listener (phone access, on by default) are behind it.
 *
 * Then call the plugin's MCP tool as that Session would:
 *   HERDR_PANE_ID=qa:lead SHEPHRD_PORT=4870 node plugins/claude-code/mcp/shephrd-mcp.mjs   (tools/call request_secret)
 * and the card shows up on the Mac app (`SHEPHRD_PORT=4870`) and on a phone paired through the printed link. Save it,
 * and the tool returns `{saved: true, name, path}`; the value is in `QA_CWD/.env` and nowhere else.
 *
 * Env: QA_PORT (4870), SHEPHRD_LAN_PORT (4871), QA_PANE, QA_CWD. Writes only to `SHEPHRD_DATA_DIR` (default: a new temp
 * dir) and the env file. Nothing here reaches herdr.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import type { AttentionItem, FleetState, Orchestrator, ServerEvent } from '@shephrd/shared';
import os from 'node:os';
import path from 'node:path';

const port = Number(process.env.QA_PORT ?? 4870);
process.env.SHEPHRD_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'shephrd-qa-secrets-'));
process.env.SHEPHRD_LAN_PORT ??= '4871';
process.env.SHEPHRD_LAN ??= '1';

const express = (await import('express')).default;
const { localOnly } = await import('../src/http/guard.ts');
const { redactJsonBodies, sseFrame } = await import('../src/http/redact-out.ts');
const { SecretRequests, secretCard } = await import('../src/secrets/requests.ts');
const { secretRouter } = await import('../src/secrets/routes.ts');
const { LanListener } = await import('../src/lan/listener.ts');
const { lanRouter } = await import('../src/lan/routes.ts');
const { db } = await import('../src/store/db.ts');

const PANE = process.env.QA_PANE ?? 'qa:lead';
let CWD = process.env.QA_CWD;
if (!CWD) {
  CWD = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'shephrd-qa-secrets-wt-')));
  mkdirSync(CWD, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: CWD });
  writeFileSync(path.join(CWD, '.gitignore'), '.env\n');
  writeFileSync(path.join(CWD, '.env'), '# existing settings stay\nPORT=4000\n');
}
const WS = 'wQA';
const now = Date.now();
const tally = { total: 0, working: 0, blocked: 0 };

const orch = {
  id: `${WS}:t1`,
  workspaceId: WS,
  name: 'Payments webhook',
  leadPaneId: PANE,
  agents: [{ paneId: PANE, tabId: `${WS}:t1`, workspaceId: WS, kind: 'claude', name: 'claude', topic: null, status: 'working', cwd: CWD, sessionId: null, hasTranscript: false, lastActivityAt: now, handle: 'claude' }],
  status: 'working',
  lastActivityAt: now,
  spawnCount: { planners: { ...tally, inProcess: 0 }, tasks: tally },
  spawned: [],
  needsYou: false,
  level: 'project',
  plan: null,
  phase: 'working',
  session: { herdrWorkspaceId: WS, branch: 'feat/payments-webhook', path: CWD, requestId: null, inTab: true, kind: 'feature', outcome: 'pr' },
  pendingPrompt: null,
} as unknown as Orchestrator;

const state = {
  herdrConnected: true,
  herdrVersion: 'qa',
  updatedAt: now,
  workspaces: [
    {
      id: WS,
      name: 'shop',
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
const requests = new SecretRequests();
const items = (): AttentionItem[] => requests.forWorkspace(WS).map(secretCard);

const fleet = {
  state,
  refreshNow() {
    state.updatedAt = Date.now();
    emit({ type: 'state', state });
    emit({ type: 'attention', workspaceId: WS, items: items() });
    console.log(`[qa] open requests: ${items().map((i) => i.secret!.name).join(', ') || 'none'}`);
  },
  orchestratorOf: (pane: string) => (pane === PANE ? orch : undefined),
  workspaceOf: () => state.workspaces[0],
};

const api = express.Router();
api.use(express.json({ limit: '256kb' }));
api.use(redactJsonBodies);
api.use(secretRouter(fleet as never, requests));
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
api.get('/agents/:paneId/content', (_req, res) => void res.json({ mode: 'transcript', sessionId: 'qa', messages: [] }));
api.get('/standups', (_req, res) => void res.json([]));
api.get('/workspaces/known', (_req, res) => void res.json({ known: [], home: os.homedir() }));
api.get('/workspaces/:id/agent', (_req, res) =>
  void res.json({ agent: state.workspaces[0]!.workspaceAgent, paneId: `agent:${WS}`, content: { mode: 'transcript', sessionId: 'qa', messages: [] } }),
);
api.get('/artifacts', (_req, res) => void res.json([]));
api.get('/audit', (_req, res) => void res.json({ ok: true, missing: [], notes: [] }));

const lan = new LanListener({ api, db, dir: path.join(process.env.SHEPHRD_DATA_DIR!, 'lan'), localPort: port });
await lan.init();
const app = express();
app.use(localOnly);
app.use('/api/lan', lanRouter(lan));
app.use('/api', api);
app.listen(port, '127.0.0.1', async () => {
  console.log(`[qa] stand-in Shephrd on http://127.0.0.1:${port} · data ${process.env.SHEPHRD_DATA_DIR} · pane ${PANE} · worktree ${CWD}`);
  try {
    lan.startPairing();
    console.log(`[qa] pair a phone: ${lan.status().pairing?.link}`);
  } catch (err) {
    console.log(`[qa] phone access off: ${(err as Error).message}`);
  }
});
