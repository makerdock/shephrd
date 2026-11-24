import type { FleetState, ServerEvent, Workspace, WorkspacePatch } from '@shephrd/shared';

/**
 * What a change to `fleet.state` is sent as over `/api/events`. A whole `state` is ~100 KB, mostly fields that rarely
 * change (closed Sessions, schedules, profiles), and it changes about once a second during a Status check pass (one
 * Verdict at a time) or while agents work (activity times). So when only Workspaces' fields changed, this sends a
 * `state-patch` with just those fields; anything else (a Workspace added, removed or moved, herdr or Laya) sends the
 * whole `state`, and so does the first change after `resyncMs`.
 */
export class StatePublisher {
  /** The JSON of each Workspace field as last sent, by Workspace id. */
  private sent = new Map<string, Map<string, string>>();
  /** The JSON of everything but the Workspaces' fields (their ids and order included), as last sent. */
  private shell = '';
  private lastFullAt = 0;
  private readonly resyncMs: number;

  constructor(resyncMs = 5 * 60_000) {
    this.resyncMs = resyncMs;
  }

  /** The event for `state`, or null when nothing changed since the last one. `state.updatedAt` is not compared. */
  next(state: FleetState, now = Date.now()): ServerEvent | null {
    const fields = new Map(state.workspaces.map((w) => [w.id, fieldJson(w)] as const));
    const shell = JSON.stringify({ ...state, updatedAt: 0, workspaces: state.workspaces.map((w) => w.id) });
    const patches: WorkspacePatch[] = [];
    if (shell === this.shell) {
      for (const w of state.workspaces) {
        const before = this.sent.get(w.id)!;
        const after = fields.get(w.id)!;
        const patch: WorkspacePatch = { id: w.id };
        let changed = false;
        for (const key of new Set([...before.keys(), ...after.keys()])) {
          if (before.get(key) === after.get(key)) continue;
          (patch as Record<string, unknown>)[key] = (w as unknown as Record<string, unknown>)[key] ?? null;
          changed = true;
        }
        if (changed) patches.push(patch);
      }
      if (!patches.length) return null;
    }
    this.sent = fields;
    this.shell = shell;
    if (patches.length && now - this.lastFullAt < this.resyncMs) return { type: 'state-patch', workspaces: patches, updatedAt: state.updatedAt };
    this.lastFullAt = now;
    return { type: 'state', state };
  }
}

/** Each top-level field of a Workspace as JSON, `id` left out (it is the key). Undefined fields are absent. */
function fieldJson(w: Workspace): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(w)) if (key !== 'id' && value !== undefined) out.set(key, JSON.stringify(value));
  return out;
}
