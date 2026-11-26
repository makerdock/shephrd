import fs from 'node:fs';
import path from 'node:path';
import { TAB_AGENT_KINDS, type HarnessSettings, type TabAgentKind } from '@shephrd/shared';
import { config } from './config.ts';

/**
 * The "primary harness": which `TabAgentKind` an agent starts on when the caller didn't pick one, per level —
 * `orchestrator` for orchestrator-level agents (the tab Workspace agent, `start_project`, `POST /workspaces/:id/tabs`,
 * `spawn_session`, an idea's planning agent), `worker` for a local `spawn_worker` Worker. The apps edit it
 * (`GET`/`PUT /api/settings`); it is global to Shephrd: nothing in a repo is ever read to decide which harness runs.
 * Cloud Sessions and the headless Workspace agent are the Claude Agent SDK either way.
 */

export const DEFAULT_SETTINGS: HarnessSettings = { orchestrator: 'claude', worker: 'claude' };

const file = () => path.join(config.dataDir, 'settings.json');

export function readHarnessSettings(): HarnessSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...parseHarnessSettings(JSON.parse(fs.readFileSync(file(), 'utf8'))) };
  } catch {
    return { ...DEFAULT_SETTINGS }; // missing or torn: Claude Code everywhere, as before
  }
}

export function writeHarnessSettings(settings: HarnessSettings): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file());
}

/**
 * The part of a settings body that parses: each present field must be a `TabAgentKind`, anything else is dropped, so a
 * PUT can carry just one level. Null when the body isn't an object at all.
 */
export function parseHarnessSettings(raw: unknown): Partial<HarnessSettings> | null {
  if (!raw || typeof raw !== 'object') return null;
  const { orchestrator, worker } = raw as { orchestrator?: unknown; worker?: unknown };
  const out: Partial<HarnessSettings> = {};
  if (TAB_AGENT_KINDS.includes(orchestrator as TabAgentKind)) out.orchestrator = orchestrator as TabAgentKind;
  if (TAB_AGENT_KINDS.includes(worker as TabAgentKind)) out.worker = worker as TabAgentKind;
  return out;
}
