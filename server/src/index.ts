// First: Node's diagnostic report must never reverse-resolve sockets (the Agent SDK builds one per query on Linux).
import { raisePlaybookUpdateCard } from './playbook/update-card.ts';
import './node-report.ts';
import './devlog/install.ts';
import { repairShephrdMarketplaceAtStart } from './setup/plugin-marketplace.ts';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config } from './config.ts';
import { registerServer } from './host-servers.ts';
import { serverIdentity } from './server-info.ts';
import { Fleet } from './fleet.ts';
import { HerdrAutostart } from './herdr/autostart.ts';
import { localOnly } from './http/guard.ts';
import { apiRouter } from './http/routes.ts';
import { LanListener } from './lan/listener.ts';
import { lanRouter } from './lan/routes.ts';
import { deliverToWorkspaceAgent } from './public-host/delivery.ts';
import { PublicHost } from './public-host/listener.ts';
import { publicHostArtifactsRouter, publicHostRouter } from './public-host/routes.ts';
import { instaboxKeys, keysRouter } from './secrets/keys-routes.ts';
import { Apns } from './notify/apns.ts';
import { wireNotifications } from './notify/wire.ts';
import { db } from './store/db.ts';
import { describePurge, runPurgeOnce } from './store/purge-secrets.ts';
import { startCloud } from './cloud/session.ts';
import { backfillChatMedia } from './media/chat-media.ts';
import { stats } from './transcripts/stats.ts';
import { ideaAgentPanes } from './herdr/model.ts';
import { ideasHome } from './ideas/home.ts';
import { ideasRouter } from './ideas/routes.ts';
import { IdeaArchiver, fleetArchiveDeps, liveIdeaActivity } from './ideas/archive.ts';
import { enableWarmCheapModel, warmCheapModel } from './workspace-agent/cheap-model.ts';
import { setupPath } from './setup/exec.ts';
import { loadGuard, startLoadGuard } from './system/live.ts';
import { registerLaunchers } from './system/launchers.ts';
import { startInterruptedReports } from './workspace-agent/background-work.ts';
import { sweepUploads } from './handoff/store.ts';
import { startWorktreeSweep } from './worktrees/live.ts';
import { scratch, startScratchCleanup } from './scratch/live.ts';
import { pinExistingInstall } from './workspace-agent/orchestrator-harness.ts';
import { migrationsFor } from './workspace-agent/migration.ts';
import { idleSources, startAutoUpdate } from './update/auto-live.ts';
import { registryOf } from './skills/routes.ts';
import { SkillsService } from './skills/service.ts';
import { createUpdates, startUpdateTimer } from './skills/updates.ts';
import { linkBuiltinSkills } from './skills/builtin-link.ts';
import { shutdown } from './shutdown.ts';
import { updates } from './update/service.ts';
import { listenProblem } from './listen-problem.ts';

// Tools Shephrd installs land in ~/.local/bin (setup/): everything this process spawns must find them there.
process.env.PATH = setupPath();

// Before any Workspace agent starts: an install with prior state is pinned to the harness it runs today, so the eve default
// (new installs and new agents only) never reaches it (workspace-agent/orchestrator-harness.ts).
if (pinExistingInstall()) console.log('[shephrd] pinned the Workspace agent harness of this existing install');

const fleet = new Fleet();
// No herdr server answering? Start one (detached, outlives this process), and again if it dies, at most every 5 min.
fleet.herdrAutostart = new HerdrAutostart({ socketPath: config.herdrSocket, bin: config.herdrBin, enabled: config.herdrAutostart });
// How chats are being read (transcripts vs screen fallbacks), one line every 5 minutes; live at GET /api/stats/transcripts.
setInterval(() => console.log(stats.summary()), 5 * 60_000).unref();
fleet.setMaxListeners(100);
fleet.start();
// A hand-edited global playbook is never upgraded; say once per default version that a new one is available.
void raisePlaybookUpdateCard(fleet).catch((err) => console.error('[playbook] update card failed:', (err as Error).message));
// Cloud Sessions: re-attach the bridge to every ☁︎ tab, and reap orphaned boxes (no-op without cloud Sessions).
startCloud(fleet);
// The load guard (system/): samples this Mac every 15 s, queues spawns and pauses heavy agents when it is overloaded.
startLoadGuard(fleet);
// The hard local-agent limit's queue (system/slots.ts): launches left waiting by the last run start again from here.
registerLaunchers(fleet);
// What the Workspace agents' tools had accepted when the last run ended (workspace-agent/background-work.ts): said once, as a [report].
startInterruptedReports(fleet, () => idleSources.agents);
// Session worktrees whose work is over (worktrees/): removed on start and hourly; unsure ones go on a Needs-you card.
startWorktreeSweep(fleet);
// Self-update and housekeeping (update/auto.ts): only while the idle gate says nothing is happening; settings in <dataDir>/auto-update.json.
startAutoUpdate(fleet);
// Files Sessions handed over (handoff/): kept 14 days, swept on start and every 6 hours.
sweepUploads();
// Temp folders of Claude Code sessions that ended outside Shephrd (scratch/): first 2 min after start, then with the uploads.
startScratchCleanup(fleet, migrationsFor);
setInterval(() => {
  sweepUploads();
  void scratch.sweep();
}, 6 * 3600_000).unref();

const app = express();
app.disable('x-powered-by');
app.use(localOnly);
// One API router instance, shared with the opt-in LAN listener (phone access), which reaches it only through its own
// token check and route allowlist (lan/app.ts). Its management routes live on this listener only.
// (Since device scopes: full-scope LAN devices get the management router as well; see `manage` below.)
// Skills: one service for the routes and the daily update check (skills/), so they share its write queue.
const skillsService = new SkillsService({ emit: (ev) => fleet.emit('event', ev) });
const skillUpdates = createUpdates({ registry: registryOf(skillsService) });
const api = apiRouter(fleet, { service: skillsService, updates: skillUpdates });
// The daily update check (D5) while `skills.checkUpdates` is on: records `update`, never applies one.
startUpdateTimer(skillUpdates, config.dataDir);
// Ideas (ideas/): the ideas folder's IDEA.md ideas and their planning agents. On the same router, so the LAN allowlist
// and the body parsers and redaction above apply; a change on disk or in the store goes out as the SSE `ideas` event.
// The archive sweep (ideas/archive.ts): graduated and 5-day-stale ideas are hidden (never deleted), on start and hourly.
const ideaArchiver = new IdeaArchiver(fleetArchiveDeps(fleet));
api.use(ideasRouter(fleet, { archiver: ideaArchiver }));
ideasHome.agentPanes = () => (fleet.snapshot ? ideaAgentPanes(fleet.snapshot) : new Map());
ideasHome.agentActivity = () => liveIdeaActivity(fleet);
ideaArchiver.start();
ideasHome.on('ideas', (ideas) => fleet.emit('event', { type: 'ideas', ideas }));
ideasHome.start();
// Every store has created its tables by now (on import). Redact secrets written before redaction existed, once.
try {
  const purged = runPurgeOnce(db, config.dataDir);
  if (purged) console.log(`[shephrd] secret purge: ${describePurge(purged)}`);
} catch (err) {
  console.error('[shephrd] secret purge failed:', (err as Error).message);
}
// Chat images: once per data dir, store the images recent transcripts still name while their files exist, so a Session
// closing later doesn't take them out of the chat (media/chat-media.ts). In the background, after startup settles.
setTimeout(() => {
  backfillChatMedia()
    .then((r) => r && console.log(`[shephrd] chat images backfill: ${r.stored} of ${r.images} stored from ${r.files} transcripts`))
    .catch((err) => console.error('[shephrd] chat images backfill failed:', (err as Error).message));
}, 15_000).unref();
const apns = new Apns();
// Full-scope devices (a Mac driving this server remotely) get the management router over the LAN too, minus
// `PUT /api/lan`; their writes are logged to <dataDir>/remote-audit.jsonl.
const lan = new LanListener({
  api,
  db,
  dir: path.join(config.dataDir, 'lan'),
  localPort: config.port,
  manage: lanRouter,
  auditFile: path.join(config.dataDir, 'remote-audit.jsonl'),
  pushConfigured: () => apns.configured(),
});
// Needs-you notifications: a `notify` event for the Mac and an APNs push for paired phones, once per new card.
wireNotifications(fleet, lan.devices, apns);
app.use('/api/lan', lanRouter(lan));
// The public artifact host (public-host/): its own listener and Express app, off unless turned on. Its management
// routes (they show the viewer password) are on this localhost listener only, never on the API router the LAN reaches.
const publicHost = new PublicHost({
  dir: path.join(config.dataDir, 'public-host'),
  deps: {
    workspaceName: (id) => fleet.state.workspaces.find((w) => w.id === id)?.name ?? id,
    deliver: deliverToWorkspaceAgent,
  },
});
app.use('/api/public-host', publicHostRouter(publicHost));
// The Workspace's artifact list for the Mac (no password in it): on the API router, so a full-scope LAN device gets it, a phone does not.
api.use('/public-host', publicHostArtifactsRouter(publicHost));
// Settings → Keys & secrets (secrets/keys-routes.ts): on the API router, so the LAN app's allowlist and denylist apply.
api.use(keysRouter({ devices: () => lan.status().devices, instabox: instaboxKeys }));
app.use('/api', api);

// Serve the built PWA when it exists (production / installed mode).
if (fs.existsSync(path.join(config.webDist, 'index.html'))) {
  app.use(
    express.static(config.webDist, {
      setHeaders(res, file) {
        // The service worker and manifest must revalidate so updates land.
        if (/(sw\.js|workbox-.*\.js|manifest\.webmanifest|index\.html)$/.test(file)) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(config.webDist, 'index.html')));
} else {
  app.get('/', (_req, res) =>
    res.type('text').send('shephrd API is running. Build the web app (npm run build) or use the Vite dev server.'),
  );
}

// Built-in plugin skills (plan-lens) resolve by their bare name in every Workspace's Sessions (skills/builtin-link.ts).
linkBuiltinSkills();
// Local Claude Sessions get the shephrd tools from the shephrd plugin; repoint its marketplace if the directory it names is gone.
void repairShephrdMarketplaceAtStart().catch((err) => console.error('[shephrd] plugin marketplace:', (err as Error).message));

const listener = app.listen(config.port, config.host, () => {
  console.log(`[shephrd] listening on http://localhost:${config.port}  (version ${serverIdentity().current().version}, herdr socket: ${config.herdrSocket})`);
  void lan.init();
  void publicHost.init().catch((err) => console.error('[shephrd] public host:', (err as Error).message));
  registerServer({ id: serverIdentity().id, pid: process.pid, port: config.port, dataDir: config.dataDir, startedAt: Date.now() });
  // The first launch of a new Claude CLI binary is slow; pay it now, not on the first unnamed idea (ideas/naming.ts).
  // Then keep one started process for the cheap calls (a warm pool of 1), unless the machine is busy.
  void warmCheapModel().then((ms) => {
    if (ms === null) return;
    console.log(`[shephrd] cheap model warmed in ${ms} ms`);
    enableWarmCheapModel(() => loadGuard.level !== 'ok');
  });
});

// Another process holds the port (a second server, or the old one still going away): say so in one line and leave,
// instead of an unhandled 'error' and its stack. The supervisor tries again (`Restart=always`, launchd's KeepAlive).
listener.on('error', (err: NodeJS.ErrnoException) => {
  console.error(`[shephrd] ${listenProblem(err, config.port, config.host)}`);
  process.exit(1);
});

// ---- Going away ------------------------------------------------------------------------------------------------------
// An update's steps and its restart reach every connected app as `server-lifecycle` events (update/service.ts), so the app
// says "updating" / "restarting" and not "unreachable".
updates.onLifecycle = (ev) => fleet.emit('event', ev);
// A stop signal (systemctl restart, launchctl kickstart, Ctrl-C): tell the apps, then leave once the frame is written.
// Without a handler Node exits at once and the apps only see the stream drop. The update's restart leaves the same way:
// `shutdown` (shutdown.ts) also ends the children this server started, so the supervisor never waits for one.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => shutdown(signal, () => fleet.emit('event', { type: 'server-lifecycle', phase: 'restarting', step: null })));
}
