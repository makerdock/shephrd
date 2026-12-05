import express from 'express';
import type { Fleet } from '../fleet.ts';
import { readCaps } from '../cloud/caps.ts';
import { InstaboxProvider } from '../cloud/instabox.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { cloudWorkerPanes } from '../cloud/session.ts';
import { LanDevices } from '../lan/devices.ts';
import { serverIdentity } from '../server-info.ts';
import { db } from '../store/db.ts';
import { loadGuard } from '../system/live.ts';
import { assembleMachines, type MachineDeps } from './assemble.ts';
import { realNomac } from './nomac.ts';

/**
 * `GET /machines` → `MachineList` (docs/API.md "Machines"). Read-only: it lists, it never starts, stops or deletes.
 * On the phone's LAN allowlist (read-only). The live deps: the server identity, the fleet's herdr state and spawned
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
    sessions: () => fleet.orchestrators().filter((o) => o.session).map((o) => ({ id: o.id, box: o.session?.cloud?.box ?? null })),
    workerBoxes: () => (fleet.snapshot ? cloudWorkerPanes(fleet.snapshot).map((w) => w.boxId) : []),
    devices: () => devices.list(),
    cloud: {
      provider,
      enabled: () => readInstaboxPrefs().enabled,
      capUsd: () => readCaps(process.env, readInstaboxPrefs()).dailyUsd,
    },
    nomac: realNomac,
    now: Date.now,
  };
}

export function machinesRouter(fleet: Fleet, deps: MachineDeps = liveMachineDeps(fleet)) {
  const r = express.Router();
  r.get('/machines', async (_req, res) => {
    res.json(await assembleMachines(deps));
  });
  return r;
}
