import os from 'node:os';
import express from 'express';
import type { Fleet } from '../fleet.ts';
import { readCaps } from '../cloud/caps.ts';
import { InstaboxProvider, hasLeaseCredential } from '../cloud/instabox.ts';
import { instanceId } from '../cloud/instance-id.ts';
import { config } from '../config.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { cloudWorkerPanes } from '../cloud/session.ts';
import { LanDevices } from '../lan/devices.ts';
import { serverIdentity } from '../server-info.ts';
import { db } from '../store/db.ts';
import { loadGuard } from '../system/live.ts';
import { originRepo } from '../cloud/repo.ts';
import { cloud } from '../cloud/session.ts';
import { stopNomac, nomacWithinCap, readNomacCap, validNomacCap, writeNomacCap } from '../cloud/nomac.ts';
import { regrantWaitingBoxes } from '../cloud/nomac-grant.ts';
import { type BoxControlDeps, controlBox } from './control.ts';
import { assembleMachines, type MachineDeps } from './assemble.ts';
import { fetchLiveMacs, readLeases, readStarters } from './nomac-macs.ts';
import { liveNomacSpend, realNomac } from '../cloud/nomac.ts';

/**
 * `GET /machines` → `MachineList` (docs/API.md "Machines"): read-only, on the phone's LAN allowlist. The control routes
 * below (box stop / resume / delete, NoMac stop and cap) are full scope only: none is on `LAN_ALLOWLIST`, so a phone gets 404. The live deps: the server identity, the fleet's herdr state and spawned
 * Sessions, the load guard's last reading, the paired devices table, Instabox (`instabox ls` / `usage`) and `nomac`.
 */
export function liveMachineDeps(fleet: Fleet): MachineDeps {
  // The listener owns its own `LanDevices`; this one only reads the same table.
  const devices = new LanDevices(db);
  const provider = new InstaboxProvider();
  return {
    server: () => ({ id: serverIdentity().id, name: serverIdentity().name }),
    herdrConnected: () => fleet.state.herdrConnected,
    load: () => loadGuard.snapshot(),
    sessions: () =>
      fleet.orchestrators().filter((o) => o.session).map((o) => ({
        id: o.id,
        box: o.session?.cloud?.box ?? null,
        title: o.plan?.title || o.name,
        workspaceName: fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.name ?? null,
        branch: o.session?.branch ?? null,
        panes: [o.leadPaneId, ...o.agents.map((a) => a.paneId)],
      })),
    workerBoxes: () => (fleet.snapshot ? cloudWorkerPanes(fleet.snapshot).map((w) => w.boxId) : []),
    workerParents: () => (fleet.snapshot ? cloudWorkerPanes(fleet.snapshot).map((w) => ({ boxId: w.boxId, paneId: w.paneId, parentPaneId: w.parentPaneId })) : []),
    workspaceName: (id) => fleet.state.workspaces.find((w) => w.id === id)?.name ?? null,
    nomacMacs: fetchLiveMacs,
    nomacStarters: readStarters,
    nomacLeases: readLeases,
    devices: () => devices.list(),
    cloud: {
      provider,
      enabled: () => readInstaboxPrefs().enabled,
      capUsd: () => readCaps(process.env, readInstaboxPrefs()).dailyUsd,
    },
    instanceId: () => instanceId(config.dataDir),
    recorded: (id) => cloud().boxes.owns({ id, meta: {} }),
    nomac: realNomac,
    leaseCredential: hasLeaseCredential,
    nomacSpend: liveNomacSpend,
    capsFacts: () => {
      const slots = loadGuard.snapshot().slots;
      const mac = process.platform === 'darwin';
      return { server: { os: mac ? 'macos' : process.platform === 'linux' ? 'linux' : 'unknown', arch: os.arch(), slots: slots ? { limit: slots.limit, used: slots.used } : null, xcode: mac, simulator: mac } };
    },
    now: Date.now,
  };
}

export function machinesRouter(fleet: Fleet, deps: MachineDeps = liveMachineDeps(fleet), control: BoxControlDeps = liveBoxControl(fleet)) {
  const r = express.Router();
  r.get('/machines', async (_req, res) => {
    res.json(await assembleMachines(deps));
  });

  const box = async (id: string, action: 'stop' | 'resume' | 'delete', body: unknown, res: express.Response) => {
    const force = (body as { force?: unknown } | undefined)?.force === true;
    const out = await controlBox(control, id, action, force);
    res.status(out.status).json(out.body);
  };
  r.post('/machines/boxes/:id/stop', (req, res) => void box(req.params.id!, 'stop', req.body, res));
  r.post('/machines/boxes/:id/resume', (req, res) => void box(req.params.id!, 'resume', req.body, res));
  r.delete('/machines/boxes/:id', (req, res) => void box(req.params.id!, 'delete', req.body, res));

  r.post('/machines/nomac/stop', async (_req, res) => {
    const out = await stopNomac(deps.nomac);
    res.status(out.stopped ? 200 : 409).json(out.stopped ? { ok: true, wasRunning: out.wasRunning } : { error: out.reason });
  });
  const raiseNomacRegrant = () => regrantWaitingBoxes(new InstaboxProvider()).catch(() => undefined);
  r.put('/machines/nomac/cap', async (req, res) => {
    const v = (req.body as { dailyUsd?: unknown } | undefined)?.dailyUsd;
    if (v !== null && !validNomacCap(v)) return void res.status(400).json({ error: 'dailyUsd must be above 0 and at most 500, or null for the default' });
    const before = readNomacCap();
    writeNomacCap(v);
    // A higher cap frees the boxes that were waiting for a key.
    if (readNomacCap() > before) void raiseNomacRegrant();
    res.json({ dailyUsd: readNomacCap(), ...(((await nomacWithinCap(deps.nomac)).ok) ? {} : { overCap: true }) });
  });
  return r;
}

/** The repo a box cloned: its Session's Workspace origin, else (a Worker's box) its Workspace's, from the box's labels. */
export function liveBoxControl(fleet: Fleet): BoxControlDeps {
  return {
    provider: new InstaboxProvider(),
    instanceId: instanceId(config.dataDir),
    repoOf: async (b) => {
      const o = fleet.orchestrators().find((x) => x.session?.cloud?.box === b.id);
      const root = o?.session?.path || fleet.state.workspaces.find((w) => w.id === b.meta.shephrd_workspace)?.root || '';
      return root ? originRepo(root) : null;
    },
    removed: (id) => cloud().bridge.untrack(id),
  };
}
