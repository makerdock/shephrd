import type { AdmitOpts, QueueRecord } from './slots.ts';
import type { Fleet } from '../fleet.ts';
import type { QueuedSpawnResult, TabAgentKind } from '@shephrd/shared';
import { loadGuard, localSlots } from './live.ts';
import { spawnSession } from '../workspace-agent/sessions.ts';
import { startProject } from '../hierarchy/projects.ts';
import { assertCanSpawnWorker, spawnWorker, type WorkerArgs } from '../hierarchy/workers.ts';
import { resolveCaller } from '../hierarchy/scope.ts';
import { promptPane } from '../cloud/prompt.ts';
import { idleSources } from '../update/auto-live.ts';
import { systemTurn } from '../transcripts/notice.ts';

/**
 * Every local launch goes through here: first the hard limit (slots.ts), and once it has a slot the load guard (which can
 * still hold it while the Mac is overloaded). The result is the start's result, or `{queued: true, …}` from either queue.
 */
type What = AdmitOpts<unknown>['what'];
type GuardOut = { queued: false; result: unknown } | QueuedSpawnResult;

/** What a queued launch moved to a box is stamped with (the row shows it): not a placement the agent chose, so `user`. */
export const MOVED_TO_BOX = { runner: 'cloud', runnerReason: 'moved to a box from the local-agent queue', runnerBy: 'user', runnerCode: 'default' } as const;

export async function admitLocal<T, C = T>(
  what: What,
  start: () => Promise<T>,
  notify: (result: T | null, err: Error | null) => void,
  cloud?: () => Promise<C>,
): Promise<{ queued: false; result: T | C; routed?: 'cloud' } | QueuedSpawnResult> {
  const guarded = async (): Promise<GuardOut> => loadGuard.admit({ kind: what.kind, label: what.label, workspaceId: what.workspaceId }, start, notify as (r: unknown, e: Error | null) => void);
  const out = await localSlots.admit<GuardOut>({
    what,
    start: guarded,
    // Started from the slot queue: if the load guard queued it again, its own callback tells the caller later.
    onStart: (r, err) => {
      if (r?.queued) return;
      notify(((r as { result: T } | null)?.result ?? null) as T | null, err);
    },
    cloud: cloud ? async () => ({ queued: false, result: await cloud() }) : undefined,
  });
  if (out.queued) return out;
  const inner = out.result;
  return inner.queued ? inner : { queued: false, result: inner.result as T | C, ...(out.routed ? { routed: out.routed } : {}) };
}

/** Rebuilds queued launches after a restart: Sessions, Projects and Workers, from their JSON payloads. */
export function registerLaunchers(fleet: Fleet) {
  const ws = (id: string | null) => {
    const w = fleet.state.workspaces.find((x) => x.id === id);
    if (!w) throw new Error('that Workspace is gone');
    return w;
  };
  const tell = (rec: QueueRecord, text: string) => {
    if (rec.callerPaneId) void promptPane(rec.callerPaneId, systemTurn('shephrd', text)).catch(() => {});
    else console.log(`[slots] ${text}`);
  };
  const text = (rec: QueueRecord, r: unknown, err: Error | null) =>
    err ? `Queued ${rec.kind} "${rec.label}" could not start: ${err.message}` : `Queued ${rec.kind} "${rec.label}" started now that a local slot is free: ${JSON.stringify(r)}`;
  const run = <T>(rec: QueueRecord, start: () => Promise<T>) => admitLocalStart(rec, start, (r, err) => tell(rec, text(rec, r, err)));

  const after = (rec: QueueRecord, r: unknown, err: Error | null) => {
    if ((r as GuardOut | null)?.queued) return; // the load guard holds it; it calls `tell` itself when it starts
    tell(rec, text(rec, (r as { result?: unknown } | null)?.result ?? null, err));
  };

  // A move to the cloud runs in the background (slots.ts `moveToCloud`): its outcome reaches the Workspace agent as a [report].
  localSlots.onMove = (rec, out, err) => {
    const what = `Queued ${rec.kind} "${rec.label}"`;
    const text = err ? `${what} could not move to the cloud: ${err.message}. It is still queued locally.` : `${what} moved to the cloud: ${JSON.stringify(out)}`;
    const agents = idleSources.agents;
    if (rec.workspaceId && agents) agents.get(rec.workspaceId).report(text);
    else if (rec.callerPaneId) tell(rec, text);
    else console.log(`[slots] ${text}`);
  };

  type SessionPayload = Parameters<typeof spawnSession>[1];
  // Moved to a box from the queue: the reason it was local no longer applies, so it says what happened instead.
  const sessionCloud = (rec: QueueRecord) =>
    spawnSession(ws(rec.workspaceId), { ...(rec.payload as SessionPayload), ...MOVED_TO_BOX, ...(rec.localOnly ? { runnerReason: `${MOVED_TO_BOX.runnerReason} (the user's override; it was local: ${rec.localOnly.reason})` } : {}) });
  localSlots.register('session', { start: (rec) => run(rec, () => spawnSession(ws(rec.workspaceId), rec.payload as SessionPayload)), notify: after, toCloud: sessionCloud });

  type ProjectPayload = { kind: TabAgentKind; prompt: string; label?: string; placement?: Parameters<typeof startProject>[5] };
  localSlots.register('project', {
    start: (rec) => {
      const p = rec.payload as ProjectPayload;
      return run(rec, () => startProject(ws(rec.workspaceId), p.kind, p.prompt, [], p.label, p.placement));
    },
    notify: after,
    toCloud: (rec) => {
      const p = rec.payload as ProjectPayload;
      return spawnSession(ws(rec.workspaceId), { title: p.label?.trim() || p.prompt.slice(0, 48), prompt: p.prompt, request: (p.prompt.split('\n')[0] ?? p.prompt).slice(0, 200), kind: 'feature', ...MOVED_TO_BOX });
    },
  });

  localSlots.register('worker', {
    start: (rec) =>
      run(rec, () => {
        const c = resolveCaller(fleet, rec.callerPaneId ?? undefined);
        assertCanSpawnWorker(c);
        return spawnWorker(c, rec.payload as WorkerArgs);
      }),
    notify: after,
  });
  localSlots.restore();
}

/** A restored record's start: the load guard in front of `start`, telling the caller when it runs. */
function admitLocalStart(rec: QueueRecord, start: () => Promise<unknown>, notify: (r: unknown, err: Error | null) => void): Promise<GuardOut> {
  return loadGuard.admit({ kind: rec.kind, label: rec.label, workspaceId: rec.workspaceId }, start, notify);
}
