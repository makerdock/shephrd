import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { DataSource, ProdWatchResponse, ServerEvent, Workspace } from '@shephrd/shared';
import { loadAdapters } from './adapters/registry.ts';
import type { ProdWatchPipeline } from './pipeline.ts';
import { defaultBranch, onPrMerged } from '../workspace-agent/attention.ts';
import { workspaceRepos } from '../workspace-agent/scope.ts';
import { ProdWatchScanner } from './scanner.ts';
import { DetectTriggers, mergeListener } from './triggers.ts';
import { getSettings, getSourceByKind, upsertSource } from './store.ts';

/**
 * Prod watch's HTTP surface and startup wiring. `GET /prodwatch` is read-only (docs/API.md "Prod watch") and is mounted
 * like the Supervisor's routes: behind the same guard, which this change does not touch. The scanner's 60 s timer starts
 * here, next to the Routines 30 s tick.
 */

const JOURNAL_CADENCE_MS = 120_000;

/** Workspaces whose checkout is the Shephrd repo itself (it has this very scanner). */
export const shephrdWorkspaces = (workspaces: readonly Pick<Workspace, 'id' | 'root'>[]): string[] =>
  workspaces.filter((w) => w.root && fs.existsSync(path.join(w.root, 'server', 'src', 'prodwatch', 'scanner.ts'))).map((w) => w.id);

/** The local journal source for the Shephrd repo's Workspace: always on, no detection or connect step. Linux only (journald). */
export function ensureJournalSource(workspaceIds: readonly string[], now: number, platform: string = process.platform): DataSource | null {
  const workspaceId = workspaceIds[0];
  if (platform !== 'linux' || !workspaceId || getSourceByKind(workspaceId, 'shephrd-journal')) return null;
  return upsertSource({
    id: `ds-journal-${workspaceId}`,
    workspaceId,
    kind: 'shephrd-journal',
    status: 'connected',
    evidence: ['local: journalctl -u shephrd (system unit)'],
    connection: { via: 'local', ref: null },
    cadenceMs: JOURNAL_CADENCE_MS,
    lastScanAt: null,
    cursor: null,
    baseline: null,
    error: null,
    createdAt: now,
  });
}

export function prodwatchRouter(fleet: { state: { workspaces: Workspace[] }; emit: (event: 'event', ev: ServerEvent) => unknown }, opts: { scanner?: ProdWatchScanner; start?: boolean; pipeline?: ProdWatchPipeline; raiseCards?: (workspaceId: string) => unknown } = {}) {
  const r = express.Router();
  const triggers = new DetectTriggers({ workspaces: () => fleet.state.workspaces, rescanned: opts.raiseCards });
  const scanner =
    opts.scanner ??
    new ProdWatchScanner({
      adapters: loadAdapters,
      emit: (ev) => fleet.emit('event', ev),
      ensureSources: (now) => void ensureJournalSource(shephrdWorkspaces(fleet.state.workspaces), now),
      onTick: (now) => triggers.onTick(now),
      onAdmitted: (a) => opts.pipeline?.onAdmitted(a),
      onResolved: (a) => opts.pipeline?.onResolved(a),
    });
  if (opts.pipeline) opts.pipeline.publish = () => fleet.emit('event', { type: 'prodwatch', state: scanner.state() });
  if (opts.start !== false) {
    onPrMerged(
      mergeListener({
        workspaces: () => fleet.state.workspaces,
        repos: workspaceRepos,
        defaultBranch,
        merged: (workspaceId, ev) => {
          scanner.recordMerge(workspaceId, ev);
          triggers.onMerge(workspaceId, Date.now());
        },
      }),
    );
    scanner.start();
    opts.pipeline?.start();
  }

  r.get('/prodwatch', (_req, res) => {
    const body: ProdWatchResponse = { state: scanner.state(), settings: getSettings() };
    res.json(body);
  });

  return Object.assign(r, { scanner });
}
