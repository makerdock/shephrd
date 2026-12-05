import express from 'express';
import type { RunnerPin } from '@shephrd/shared';
import { isRunnerPin, readRunnerPin, writeRunnerPin } from './runner-pin.ts';

/** What the route needs from `Fleet`, so tests can stand one in. */
export interface RunnerPinSource {
  /** The Workspace's checkout path, or null when unknown / it has none. */
  workspaceRoot(id: string): string | null | undefined;
  /** A pin changed: refresh `Workspace.runnerDefault` and publish state. */
  runnerPinChanged(id: string): void;
}

/**
 * `GET|PUT /workspaces/:id/runner-default` `{runner: 'auto'|'local'|'cloud'}`: where new Sessions run (`runner-pin.ts`).
 * Behind `guard.ts` like every route; not on the phone's allowlist (it reads the value in `state`).
 */
export function runnerPinRouter(fleet: RunnerPinSource) {
  const r = express.Router();
  const rootOf = (id: string) => fleet.workspaceRoot(id) ?? null;

  r.get('/workspaces/:id/runner-default', (req, res) => {
    const root = rootOf(req.params.id);
    if (!root) return void res.status(404).json({ error: 'workspace not found or has no folder' });
    res.json({ runner: readRunnerPin(root) satisfies RunnerPin });
  });

  r.put('/workspaces/:id/runner-default', (req, res) => {
    const root = rootOf(req.params.id);
    if (!root) return void res.status(404).json({ error: 'workspace not found or has no folder' });
    const runner = (req.body as { runner?: unknown } | undefined)?.runner;
    if (!isRunnerPin(runner)) return void res.status(400).json({ error: "runner must be 'auto', 'local' or 'cloud'" });
    writeRunnerPin(root, runner);
    fleet.runnerPinChanged(req.params.id);
    res.json({ runner });
  });

  return r;
}
