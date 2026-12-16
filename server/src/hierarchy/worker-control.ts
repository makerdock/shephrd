import type { SpawnedAgent } from '@shephrd/shared';
import { TOOL_LAUNCH_WAIT_MS, promptPane } from '../cloud/prompt.ts';
import { cloudActed, workerBoxes } from '../cloud/session.ts';
import { closePane, deliveryNote, removeWorktree, type PromptDelivery } from '../herdr/client.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { unsaved } from '../workspace-agent/sessions.ts';
import { type Caller, ScopeError } from './scope.ts';
import type { Fleet } from '../fleet.ts';
import { closingScratch } from '../scratch/live.ts';

/**
 * `close_worker` and `message_worker`: a Project agent closes, or writes to, a Worker it spawned (`spawn_worker`), local
 * or in a box. The Worker must be one of the caller's own (`Orchestrator.spawned`); nothing else is reachable.
 *
 * close: a box Worker's box is released (`cloud/worker-boxes.ts`: deleted once its work is pushed); a local Worker's
 * worktree is checked with `unsaved`. Either refuses (409) while there is unpushed work unless `discard`, then the pane goes.
 */
export interface WorkerControlDeps {
  release(boxId: string, opts: { discard: boolean }): Promise<{ released: true; deleted: boolean } | { released: false; reason: string; branch: string | null }>;
  unsaved(cwd: string): Promise<string[]>;
  cwdOf(paneId: string): string | null;
  closePane(paneId: string): Promise<void>;
  removeWorktree(workspaceId: string): Promise<void>;
  /** Taken before the Worker closes, called once it has: its scratch folder goes (scratch/live.ts). */
  scratch(where: { pane: string; workspace?: string }): () => void;
  prompt(paneId: string, text: string): Promise<PromptDelivery | void>;
  acted(paneId: string): void;
}

export const realControlDeps = (fleet: Fleet): WorkerControlDeps => ({
  release: (boxId, opts) => workerBoxes().release(boxId, opts),
  unsaved,
  cwdOf: (paneId) => fleet.herdrAgent(paneId)?.cwd ?? null,
  closePane,
  removeWorktree: (ws) => removeWorktree(ws, true),
  scratch: (where) => closingScratch(fleet, where),
  prompt: (paneId, text) => promptPane(paneId, text, { launchWaitMs: TOOL_LAUNCH_WAIT_MS }),
  acted: cloudActed,
});

function workerOf(c: Caller, ref: unknown): SpawnedAgent {
  if (c.level !== 'project') throw new ScopeError(403, 'only a Project agent can close or message its Workers');
  if (typeof ref !== 'string' || !ref.trim()) throw new ScopeError(400, 'worker (its pane id) is required');
  const w = c.orchestrator.spawned.find((x) => x.paneId === ref.trim());
  if (!w) throw new ScopeError(404, `no Worker ${ref} under you; \`hierarchy\` lists your Workers`);
  return w;
}

export async function closeWorker(c: Caller, args: { worker?: unknown; discard?: unknown }, deps: WorkerControlDeps) {
  const w = workerOf(c, args.worker);
  const discard = args.discard === true;
  const refuse = (what: string) => new ScopeError(409, `Worker ${w.paneId} has ${what}. Have it commit, push and open a PR first, or close it with discard: true to drop that work.`);
  if (w.runner === 'cloud' && w.box) {
    const out = await deps.release(w.box, { discard });
    if (!out.released) throw refuse(out.reason.replace(/^the cloud box has /, '').replace(/\. Have it.*$/, '') + (out.branch ? ` on ${out.branch}` : ''));
    await deps.closePane(w.paneId).catch(() => {});
    return { ok: true, closed: w.paneId, runner: 'cloud' as const, box: w.box, boxDeleted: out.deleted };
  }
  const cwd = deps.cwdOf(w.paneId);
  const lost = discard ? [] : cwd ? await deps.unsaved(cwd) : ["a checkout that couldn't be found"];
  if (lost.length) throw refuse(lost.join(', '));
  // A Worker in a herdr worktree workspace of its own goes with that workspace; one that is a tab of the Project's just closes.
  const own = w.workspaceId !== c.orchestrator.workspaceId;
  const freeScratch = deps.scratch({ pane: w.paneId, ...(own ? { workspace: w.workspaceId } : {}) });
  if (own) await deps.removeWorktree(w.workspaceId);
  else await deps.closePane(w.paneId);
  freeScratch();
  return { ok: true, closed: w.paneId, runner: 'local' as const };
}

export async function messageWorker(c: Caller, args: { worker?: unknown; text?: unknown }, deps: WorkerControlDeps) {
  const w = workerOf(c, args.worker);
  if (typeof args.text !== 'string' || !args.text.trim()) throw new ScopeError(400, 'text is required');
  const delivery = (await deps.prompt(w.paneId, systemTurn('shephrd', `Message from your Project agent: ${args.text.trim()}`))) ?? 'picked_up';
  deps.acted(w.paneId);
  const note = deliveryNote(delivery);
  return { ok: true, delivered: w.paneId, delivery, ...(note ? { note } : {}) };
}
