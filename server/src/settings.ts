import fs from 'node:fs';
import path from 'node:path';
import { TAB_AGENT_KINDS, type HarnessSettings, type TabAgentKind } from '@shephrd/shared';
import { config } from './config.ts';

/**
 * The "primary harness": which `TabAgentKind` an agent starts on when the caller didn't pick one, per level —
 * `orchestrator` for orchestrator-level agents (the tab Workspace agent, `start_project`, `POST /workspaces/:id/tabs`,
 * `spawn_session`, an idea's planning agent), `worker` for a local `spawn_worker` Worker. The apps edit it
 * (`GET`/`PUT /api/settings`); it is global to Shephrd: nothing in a repo is ever read to decide which harness runs.
 * The primary also updates headless Workspace chats (unless they run on eve, which stays: `followPrimaryHarness`) and
 * queues open local sessions for migration. Cloud Sessions
 * still require Claude. Explicit Worker settings are independent.
 */

export const DEFAULT_SETTINGS: HarnessSettings = { orchestrator: 'claude', worker: 'claude' };

type SettingsSource = 'primary' | 'orchestrator';
const listeners = new Set<(next: HarnessSettings, previous: HarnessSettings, source: SettingsSource) => void>();
export function onHarnessSettingsChange(listener: (next: HarnessSettings, previous: HarnessSettings, source: SettingsSource) => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const file = () => path.join(config.dataDir, 'settings.json');

export function readHarnessSettings(): HarnessSettings {
  try {
    return { ...DEFAULT_SETTINGS, ...parseHarnessSettings(JSON.parse(fs.readFileSync(file(), 'utf8'))) };
  } catch {
    return { ...DEFAULT_SETTINGS }; // missing or torn: Claude Code everywhere
  }
}

export function writeHarnessSettings(settings: HarnessSettings, source: SettingsSource = 'primary'): void {
  const previous = readHarnessSettings();
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file());
  for (const listener of listeners) listener(settings, previous, source);
}

/**
 * The part of a settings body that parses: each present field must be a `TabAgentKind`, anything else is dropped, so a
 * PUT can carry just one level. Null when the body isn't an object at all.
 */
export function parseHarnessSettings(raw: unknown): Partial<HarnessSettings> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { orchestrator, worker } = raw as { orchestrator?: unknown; worker?: unknown };
  const out: Partial<HarnessSettings> = {};
  if (orchestrator !== undefined && !TAB_AGENT_KINDS.includes(orchestrator as TabAgentKind)) return null;
  if (worker !== undefined && !TAB_AGENT_KINDS.includes(worker as TabAgentKind)) return null;
  if (TAB_AGENT_KINDS.includes(orchestrator as TabAgentKind)) out.orchestrator = orchestrator as TabAgentKind;
  if (TAB_AGENT_KINDS.includes(worker as TabAgentKind)) out.worker = worker as TabAgentKind;
  return out;
}
