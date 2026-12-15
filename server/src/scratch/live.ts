import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { getSnapshot } from '../herdr/client.ts';
import { keepTranscriptImages } from '../media/chat-media.ts';
import { ScratchCleanup } from './cleanup.ts';
import { SESSION_ID } from './folders.ts';
import { readUses } from './uses.ts';

/**
 * The one live `ScratchCleanup`, and what the close paths call. Importing starts nothing: `startScratchCleanup`
 * (index.ts) gives it the fleet and runs the first sweep; later ones run on index.ts's 6-hourly housekeeping timer.
 */

/** The first sweep waits for herdr's first snapshot and for startup to settle. */
const FIRST_SWEEP_MS = 2 * 60_000;

/** The sessions a tab went on from in another harness (workspace-agent/migration.ts). */
type Migrated = (orchestratorId: string) => { sourceSessionId: string | null; sourceClosed: boolean }[];
let migrations: Migrated = () => [];
let fleetRef: Fleet | null = null;
const movedFrom = (orchestratorId: string) => migrations(orchestratorId).flatMap((m) => (m.sourceClosed && m.sourceSessionId ? [m.sourceSessionId] : []));

/** Session id → the project folders with a transcript of it. */
function transcripts(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const dir of list(config.claudeProjectsDir)) {
    for (const f of list(path.join(config.claudeProjectsDir, dir))) {
      const id = f.endsWith('.jsonl') ? f.slice(0, -6) : '';
      if (SESSION_ID.test(id)) out.set(id, [...(out.get(id) ?? []), dir]);
    }
  }
  return out;
}

function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export const scratch = new ScratchCleanup({
  uid: process.getuid?.() ?? -1,
  bases: () => [process.env.CLAUDE_CODE_TMPDIR, os.tmpdir(), '/tmp'],
  staging: () => os.tmpdir(),
  uses: readUses,
  open: async () => {
    if (!fleetRef?.snapshot) return null;
    const snap = await getSnapshot();
    return [...snap.agents.flatMap((a) => a.agent_session?.value ?? []), ...new Set(snap.panes.map((p) => p.tab_id))].flatMap((x) => (SESSION_ID.test(x) ? [x] : movedFrom(x)));
  },
  transcripts,
  keepImages: (id) => keepTranscriptImages((transcripts().get(id) ?? []).map((dir) => path.join(config.claudeProjectsDir, dir, `${id}.jsonl`))),
  now: Date.now,
  wait: (ms) => new Promise((r) => setTimeout(r, ms).unref()),
  log: (line) => console.log(line),
});

export function startScratchCleanup(fleet: Fleet, migrated: Migrated) {
  fleetRef = fleet;
  migrations = migrated;
  setTimeout(() => void scratch.sweep(), FIRST_SWEEP_MS).unref();
}

/**
 * Call before closing a tab, a pane or a herdr workspace, while the agents in it are still known, and call the result
 * once it has closed: their scratch folders go when the agents have really ended, in the background. An agent that
 * isn't Claude Code has no folder Shephrd can tell is its own, so its id finds nothing.
 */
export function closingScratch(fleet: Pick<Fleet, 'snapshot'>, where: { tab?: string; pane?: string; workspace?: string }, known: (string | null | undefined)[] = []): () => void {
  const inside = (fleet.snapshot?.agents ?? []).filter((a) => a.tab_id === where.tab || a.pane_id === where.pane || a.workspace_id === where.workspace);
  const ids = [...known, ...inside.map((a) => a.agent_session?.value), ...(where.tab ? movedFrom(where.tab) : [])].filter((x): x is string => !!x);
  return () => void scratch.release(ids);
}
