import express from 'express';
import type { Fleet } from '../fleet.ts';
import { composio } from '../composio/service.ts';
import { secretRequests } from '../secrets/requests.ts';
import { cardSink, recordDecision } from '../workspace-agent/chat-ask.ts';
import { agentPane } from '../workspace-agent/routes.ts';
import { ConnectError, Connector, type ConnectDeps } from './connect.ts';
import { syncDetectedSources } from './detect.ts';
import { listSources } from './store.ts';

/**
 * Prod watch's connect routes (docs/API.md "Prod watch"). Mac only: none is on the phone's allowlist (`lan/app.ts`), and
 * all sit behind `http/guard.ts` (unchanged). The phone answers the connect card itself; a key is saved through the
 * ordinary `request_secret` card.
 */
export function prodwatchConnectRouter(c: Connector, workspaceExists: (id: string) => boolean) {
  const r = express.Router();
  const fail = (res: express.Response, err: unknown) => {
    if (err instanceof ConnectError) return void res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: (err as Error).message });
  };
  r.get('/workspaces/:id/datasources', (req, res) => {
    if (!workspaceExists(req.params.id!)) return void res.status(404).json({ error: 'No such Workspace' });
    res.json(listSources(req.params.id!));
  });
  r.post('/workspaces/:id/datasources/rescan', async (req, res) => {
    try {
      res.json(await c.rescan(req.params.id!));
    } catch (err) {
      fail(res, err);
    }
  });
  r.post('/datasources/:id/connect', async (req, res) => {
    const via = (req.body as { via?: unknown } | undefined)?.via;
    if (via !== 'composio' && via !== 'secret') return void res.status(400).json({ error: 'expected {via: "composio" | "secret"}' });
    try {
      res.json(await c.connect(req.params.id!, via));
    } catch (err) {
      fail(res, err);
    }
  });
  for (const action of ['decline', 'undecline', 'disconnect'] as const) {
    r.post(`/datasources/:id/${action}`, async (req, res) => {
      try {
        res.json(await c[action](req.params.id!));
      } catch (err) {
        fail(res, err);
      }
    });
  }
  return r;
}

/** The wiring `http/routes.ts` mounts: the connector on the live fleet, listening for card picks. */
export function mountProdwatchConnect(fleet: Fleet) {
  const deps: ConnectDeps = {
    workspaces: () => fleet.state.workspaces,
    raiseCard: async (workspaceId, body) => recordDecision(fleet, workspaceId, body, agentPane(workspaceId)),
    resolveCard: (workspaceId, card, reason) => void cardSink.resolve?.(workspaceId, card, reason),
    composio,
    secretRequests,
    detect: (ws) => void (ws.root && syncDetectedSources(ws.id, ws.root)),
    emit: (ev) => fleet.emit('event', ev),
  };
  const connector = new Connector(deps);
  fleet.on('event', (ev) => void connector.onEvent(ev));
  return Object.assign(prodwatchConnectRouter(connector, (id) => fleet.state.workspaces.some((w) => w.id === id)), { connector });
}
