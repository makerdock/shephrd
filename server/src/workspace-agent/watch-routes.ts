import express from 'express';
import type { Fleet } from '../fleet.ts';
import { promptPane } from '../cloud/prompt.ts';
import { ScopeError, canRead, resolveCaller } from '../hierarchy/scope.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { AgentWatches, WatchError, receiptText, watchView, type TargetView } from './watches.ts';

const STARTED_AT = Date.now();

/**
 * `watch_agent` over the fleet (`POST /mcp/watches`): `AgentWatches` with the live world as its deps. One instance per
 * server, started with the router: running watches restored from SQLite resume on its first tick.
 */
export function liveWatches(fleet: Fleet): AgentWatches {
  const watches = new AgentWatches({
    target: (paneId): TargetView | null => {
      const snap = fleet.snapshot;
      if (!snap) return null;
      const a = snap.agents.find((x) => x.pane_id === paneId);
      return { pane: snap.panes.some((p) => p.pane_id === paneId), agent: a ? { kind: a.agent, status: a.agent_status } : null };
    },
    // Never read yet: counted from this server's start, so a server that comes up with herdr down fails watches only later.
    snapshotAgeMs: () => Date.now() - (fleet.snapshotAt || STARTED_AT),
    callerAlive: (paneId) => !fleet.snapshot || fleet.snapshot.panes.some((p) => p.pane_id === paneId),
    evidence: (paneId) => fleet.lastMessage(paneId),
    wake: (callerPane, text) => promptPane(callerPane, systemTurn('shephrd', text)),
  });
  // A fleet stand-in (route tests) has no events and no snapshots: nothing to evaluate against, so no timer either.
  if (typeof fleet.on !== 'function') return watches;
  // A turn that starts and ends between two 5 s ticks still counts as worked; a status change is evaluated at once.
  const onStatus = (paneId: string, to: string) => {
    if (to === 'working') watches.noteWorking(paneId);
    void watches.tick();
  };
  fleet.on('agent-status', (e: { agent: { paneId: string }; to: string }) => onStatus(e.agent.paneId, e.to));
  fleet.on('worker-status', (e: { worker: { paneId: string }; to: string }) => onStatus(e.worker.paneId, e.to));
  fleet.on('worker-gone', () => void watches.tick());
  watches.start();
  return watches;
}

export function watchRouter(fleet: Fleet, watches: AgentWatches = liveWatches(fleet)) {
  const r = express.Router();
  /** `{action: 'start', paneId, until?, timeoutMin?, label?}` | `{action: 'list'}` | `{action: 'cancel', id}`. */
  r.post('/watches', (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const c = resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      const b = (req.body ?? {}) as Record<string, unknown>;
      const action = b.action ?? 'start';
      if (action === 'list') return void res.json({ watches: watches.list(c.paneId).map((w) => ({ ...watchView(w), ...(w.status === 'running' ? {} : { receipt: receiptText(w, null) }) })) });
      if (action === 'cancel') {
        if (typeof b.id !== 'string' || !b.id) throw new WatchError(400, 'id is required to cancel');
        return void res.json({ ok: true, watch: watchView(watches.cancel(c.paneId, b.id)) });
      }
      if (action !== 'start') throw new WatchError(400, 'action: start, list or cancel');
      const target = typeof b.paneId === 'string' ? b.paneId.trim() : '';
      if (target && !canRead(fleet, c, target)) throw new ScopeError(403, `${target} is outside your scope (${c.level} agent of ${c.orchestrator.name})`);
      const w = watches.add({ paneId: c.paneId, workspaceId: c.workspace.id }, { paneId: target, until: b.until, timeoutMin: b.timeoutMin, label: b.label });
      res.json({
        ok: true,
        watch: watchView(w),
        note: `You will get one [shephrd] message when ${w.targetPane} ${w.until.map((u) => (u === 'idle' ? 'finishes a turn' : 'blocks on a prompt')).join(' or ')}, is gone, or by ${new Date(w.expiresAt).toISOString()}. Carry on meanwhile; don't poll it.`,
      });
    } catch (err) {
      if (err instanceof WatchError || err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
      res.status(500).json({ error: (err as Error).message });
    }
  });
  return r;
}
