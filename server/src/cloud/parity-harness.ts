/**
 * The core side of the cloud parity run (#192), as a function: the server's real routers on a loopback port, the real
 * `Fleet` model over a fake herdr socket whose snapshot holds two cloud mirror panes (a Project agent's and the
 * Workspace agent's), and a `CloudBridge` + `runCall` over **whatever `BoxProvider` you pass**. `parity.test.ts` passes
 * a `FakeProvider` over temp folders (`fake-box.ts`); a live e2e script can pass the real `InstaboxProvider` and the ids
 * of two boxes it made.
 *
 * Call `startParityCore` before anything else in the process imports `config.ts`: it sets the environment the server
 * reads once (data dir, port, herdr socket, ideas folder, HOME) to fresh folders under `dir`, then loads the server.
 * Nothing touches port 4848, the live `~/.shephrd` or the real herdr. Off: the Workspace profiler (git fetch), the logo
 * finder and Status checks (model runs); `refreshNow` is a no-op. The fixture Workspace has no folder unless
 * `setRoot(true)` (a spawn needs a checkout; without one the headless Workspace agent never starts on a report).
 *
 * Not used by the server itself.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import type { BoxProvider } from './provider.ts';
import type { CloudBridge as Bridge } from './bridge.ts';
import type { Fleet as FleetT } from '../fleet.ts';

export const PARITY_WORKSPACE = 'wP';
export const PROJECT_PANE = 'wP:p2';
export const WS_PANE = 'wP:p1';
export const PROJECT_TAB = 'wP:t2';

export interface ParityCoreOptions {
  provider: BoxProvider;
  /** An empty folder; everything the server writes goes under it. */
  dir: string;
  /** The box whose mirror pane is the Project agent (`PROJECT_PANE`), and the Workspace agent's (`WS_PANE`). */
  boxes: { project: string; workspace: string };
  /** How often the bridge reads the boxes (ms). Default 30 (tests); a real box wants ~1000. */
  pumpMs?: number;
}

export interface Seen {
  paneId: string;
  method: string;
  route: string;
  status: number;
  event?: string;
}

export interface ParityCore {
  port: number;
  /** HOME of this process (and of local plugin / hook runs). */
  macHome: string;
  /** The Workspace's checkout (git repo with a GitHub origin, never fetched). */
  wsRoot: string;
  bridge: Bridge;
  fleet: FleetT;
  /** Every loopback request the bridge (or a handler) made, with its status. */
  seen: Seen[];
  /** Every request the app got, whoever made it. */
  appSeen: { pane: string | undefined; method: string; route: string }[];
  /** Every herdr method the server called. */
  herdrCalls: string[];
  /**
   * Errors the next `agent.prompt` calls fail with, in order; while any is left that isn't `launching: false`, `agent.get`
   * says `launch_pending` (herdr's launching agent; `launching: false` is a refusal with no launch behind it).
   */
  refusePrompt: { code: string; message: string; launching?: boolean }[];
  /** A request to the app as the Mac app would make it (`pane` adds `X-Shephrd-Pane`). */
  appCall(method: string, route: string, body?: unknown, pane?: string): Promise<{ status: number; body: any }>;
  /** Give the fixture Workspace its folder (spawns) or take it away (default). */
  setRoot(on: boolean): void;
  close(): Promise<void>;
}

export async function startParityCore(opts: ParityCoreOptions): Promise<ParityCore> {
  const { provider, dir } = opts;
  const macHome = path.join(dir, 'mac-home');
  fs.mkdirSync(macHome, { recursive: true });
  process.env.HOME = macHome;
  process.env.SHEPHRD_DATA_DIR = path.join(dir, 'data');
  fs.mkdirSync(process.env.SHEPHRD_DATA_DIR, { recursive: true });
  // The local-agent limit defaults to the host's cores − 1 (1 on a 2-core box), so the second spawn of a run would queue.
  fs.writeFileSync(path.join(process.env.SHEPHRD_DATA_DIR, 'local-agents.json'), JSON.stringify({ limit: 64 }));
  process.env.HERDR_SOCKET_PATH = path.join(dir, 'h.sock');
  process.env.SHEPHRD_HERDR_AUTOSTART = '0';
  process.env.SHEPHRD_ARTIFACT_TMP_ROOTS = '';
  process.env.SHEPHRD_IDEAS_DIR = path.join(macHome, 'ideas');
  process.env.SHEPHRD_CLOUD_SNAPSHOT ??= 'parity-snapshot';
  process.env.SHEPHRD_CLOUD_MAX ??= '20';
  delete process.env.SHEPHRD_MEMORY_EMBEDDINGS;
  delete process.env.HERDR_PANE_ID;

  // The server listens before its modules load, so `config.port` (the cloud singleton's loopback) is this port.
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.SHEPHRD_PORT = String(port);

  const { CloudBridge } = await import('./bridge.ts');
  const { httpLoopback } = await import('./calls.ts');
  const { cloud } = await import('./session.ts');
  const { localOnly } = await import('../http/guard.ts');
  const { apiRouter } = await import('../http/routes.ts');
  const { ideasRouter } = await import('../ideas/routes.ts');
  const { Fleet } = await import('../fleet.ts');

  // ---- herdr: a fake socket over a live raw snapshot ------------------------------------------------------------
  const wsRoot = path.join(dir, 'repo');
  fs.mkdirSync(wsRoot, { recursive: true });
  spawnSync('git', ['init', '-q', '-b', 'main', wsRoot]);
  spawnSync('git', ['-C', wsRoot, 'remote', 'add', 'origin', 'https://github.com/makerdock/parity-fixture.git']);
  const projectTokens = { shephrd_parent: PARITY_WORKSPACE, shephrd_request: 'r_parity', shephrd_kind: 'feature', shephrd_runner: 'cloud', shephrd_box: opts.boxes.project };
  const wsTokens = { shephrd_level: 'workspace' };
  const raw = {
    version: 'test',
    protocol: 19,
    workspaces: [{ workspace_id: PARITY_WORKSPACE, label: 'parity', number: 1, agent_status: 'working', tab_count: 2, pane_count: 2 }],
    tabs: [
      { tab_id: 'wP:t1', workspace_id: PARITY_WORKSPACE, label: 'Workspace agent', number: 1, agent_status: 'working', pane_count: 1 },
      { tab_id: PROJECT_TAB, workspace_id: PARITY_WORKSPACE, label: '☁︎ Parity Project', number: 2, agent_status: 'working', pane_count: 1 },
    ],
    panes: [
      { pane_id: WS_PANE, tab_id: 'wP:t1', workspace_id: PARITY_WORKSPACE, cwd: wsRoot, agent_status: 'working', tokens: wsTokens },
      { pane_id: PROJECT_PANE, tab_id: PROJECT_TAB, workspace_id: PARITY_WORKSPACE, cwd: wsRoot, agent_status: 'working', tokens: projectTokens },
    ] as Record<string, unknown>[],
    layouts: [],
    agents: [
      { agent: 'claude', agent_status: 'working', cwd: wsRoot, pane_id: WS_PANE, tab_id: 'wP:t1', workspace_id: PARITY_WORKSPACE, tokens: wsTokens },
      { agent: 'claude', agent_status: 'working', cwd: wsRoot, pane_id: PROJECT_PANE, tab_id: PROJECT_TAB, workspace_id: PARITY_WORKSPACE, tokens: projectTokens },
    ] as Record<string, unknown>[],
  };
  const herdrCalls: string[] = [];
  const refusePrompt: { code: string; message: string; launching?: boolean }[] = [];
  let tabN = 10;
  /** What was started in each pane, so `agent.get` reports it whatever the default harness is. */
  const started = new Map<string, string>();
  const herdr = (method: string, p: Record<string, any>): unknown => {
    herdrCalls.push(method);
    switch (method) {
      case 'session.snapshot':
        return { snapshot: raw };
      case 'tab.create': {
        const n = ++tabN;
        const tab = { tab_id: `wP:t${n}`, workspace_id: PARITY_WORKSPACE, label: p.label ?? '', number: n, agent_status: 'idle', pane_count: 1 };
        raw.tabs.push(tab);
        raw.panes.push({ pane_id: `wP:p${n}`, tab_id: tab.tab_id, workspace_id: PARITY_WORKSPACE, cwd: p.cwd ?? wsRoot, agent_status: 'idle', tokens: {} });
        return { tab: { tab_id: tab.tab_id }, root_pane: { pane_id: `wP:p${n}` } };
      }
      case 'pane.read':
        return { read: { text: '❯ ' } };
      case 'pane.get':
        return { pane: raw.panes.find((x) => x.pane_id === p.pane_id) };
      case 'agent.get':
        return { agent: { agent: started.get(p.target) ?? 'claude', interactive_ready: true, agent_status: 'idle', launch_pending: refusePrompt.some((r) => r.launching !== false) } };
      case 'agent.start':
        started.set(p.pane_id, p.kind);
        return {};
      case 'pane.report_metadata':
      case 'pane.report_agent':
      case 'pane.send_text':
      case 'pane.send_keys':
        return {};
      case 'agent.prompt':
        if (refusePrompt.length) {
          const r = refusePrompt.shift()!;
          throw Object.assign(new Error(r.message), { code: r.code });
        }
        // herdr 0.9.5: the foreground process of a mirror pane is ssh, not the agent.
        if (raw.panes.find((x) => x.pane_id === p.target && (x.tokens as Record<string, string> | undefined)?.shephrd_runner === 'cloud')) {
          throw Object.assign(new Error(`agent ${p.target} is no longer the pane foreground process`), { code: 'agent_not_ready' });
        }
        // herdr 0.9.5: with `wait`, it answers once the agent is working (here, at once).
        return { type: 'agent_prompted', agent: { agent: 'claude', agent_status: p.wait ? 'working' : 'idle' } };
      case 'tab.close':
      case 'pane.close':
        return {};
      default:
        throw Object.assign(new Error(`fake herdr has no ${method}`), { code: 'unsupported' });
    }
  };
  const herdrServer = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const req = JSON.parse(line);
        try {
          sock.write(`${JSON.stringify({ id: req.id, result: herdr(req.method, req.params ?? {}) })}\n`);
        } catch (err) {
          sock.write(`${JSON.stringify({ id: req.id, error: { code: (err as { code?: string }).code ?? 'error', message: (err as Error).message } })}\n`);
        }
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => herdrServer.listen(process.env.HERDR_SOCKET_PATH, r));

  // ---- the server: the real Fleet model over that snapshot, the real routers ----------------------------------------
  // The process-wide cloud runner (spawned Worker boxes) runs on the same provider: made here, before any route can.
  const rt = cloud(provider);
  const fleet = new Fleet();
  const quiet = fleet as unknown as Record<string, unknown>;
  const silence = (o: unknown, methods: string[]) => {
    for (const m of methods) (o as Record<string, unknown>)[m] = () => null;
  };
  silence(quiet.profiler, ['observe', 'refreshAll']);
  silence(quiet.logos, ['observe']);
  silence(quiet.statusChecks, ['checkSoon', 'start']);
  fleet.refreshNow = () => {};
  await fleet.sync();
  const ws = fleet.state.workspaces.find((w) => w.id === PARITY_WORKSPACE);
  if (!ws || fleet.orchestratorOf(WS_PANE)?.level !== 'workspace' || fleet.orchestratorOf(PROJECT_PANE)?.session?.cloud?.box !== opts.boxes.project) {
    throw new Error('the parity fixture Workspace did not build as expected');
  }
  const setRoot = (on: boolean) => void (ws.root = (on ? wsRoot : null) as unknown as string);
  setRoot(false);

  const app = express();
  app.disable('x-powered-by');
  const appSeen: ParityCore['appSeen'] = [];
  app.use((req, _res, next) => {
    appSeen.push({ pane: req.headers['x-shephrd-pane'] as string | undefined, method: req.method, route: req.originalUrl });
    next();
  });
  app.use(localOnly);
  const api = apiRouter(fleet);
  api.use(ideasRouter(fleet));
  app.use('/api', api);
  server.on('request', app);

  const seen: Seen[] = [];
  const real = httpLoopback(() => port);
  const bridge = new CloudBridge(provider, {
    loopback: async (req) => {
      const res = await real(req);
      seen.push({ paneId: req.paneId, method: req.method, route: req.route, status: res.status, event: typeof req.body?.event === 'string' ? req.body.event : undefined });
      return res;
    },
    reportState: async () => {},
  });
  bridge.track(opts.boxes.project, PROJECT_PANE);
  bridge.track(opts.boxes.workspace, WS_PANE);
  const pump = setInterval(() => void bridge.tick(), opts.pumpMs ?? 30);

  const appCall: ParityCore['appCall'] = async (method, route, body, pane) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Shephrd': '1', ...(pane ? { 'X-Shephrd-Pane': pane } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  return {
    port,
    macHome,
    wsRoot,
    bridge,
    fleet,
    seen,
    appSeen,
    herdrCalls,
    refusePrompt,
    appCall,
    setRoot,
    close: async () => {
      clearInterval(pump);
      rt.bridge.stop();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => herdrServer.close(() => r()));
    },
  };
}
