import fs from 'node:fs';
import path from 'node:path';
import type { PaAgent, PaSettings } from '@shephrd/shared';
import { config } from '../config.ts';
import { AcpxError, PA_AGENTS, detectAgents, which } from './acpx.ts';
import { readHarnessSettings } from '../settings.ts';

export function primaryPaHarness(): PaAgent {
  const primary = readHarnessSettings().orchestrator;
  return primary === 'opencode' ? 'claude' : primary;
}

/**
 * The PA settings file, `<dataDir>/pa/settings.json`. It is global to Shephrd: nothing in a
 * repo (its `.fleet` recipe included) is ever read to decide which harness the PA runs on.
 */

export const DEFAULT_SETTINGS: PaSettings = { agent: null, model: null };

export function readSettings(file: string): PaSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ...DEFAULT_SETTINGS }; // missing or torn: automatic harness, default model
  }
  return parseSettings(raw) ?? { ...DEFAULT_SETTINGS };
}

export function writeSettings(file: string, settings: PaSettings): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * A model id as acpx and the harnesses spell them (`sonnet`, `claude-opus-4-1`, `gpt-5.2[high]`).
 * It must not start with `-`: it goes into acpx's argv, and must never be read as a flag.
 */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$/;

/**
 * Validate a settings body. Returns null when it's malformed. A blank model becomes null, which
 * means "don't pass `--model`".
 */
export function parseSettings(raw: unknown): PaSettings | null {
  if (!raw || typeof raw !== 'object') return null;
  const { agent, model } = raw as { agent?: unknown; model?: unknown };
  if (agent !== null && agent !== undefined && !PA_AGENTS.includes(agent as PaAgent)) return null;
  if (model !== null && model !== undefined && typeof model !== 'string') return null;
  const trimmed = typeof model === 'string' ? model.trim() : '';
  if (trimmed && !MODEL_ID.test(trimmed)) return null;
  return { agent: (agent as PaAgent | null | undefined) ?? null, model: trimmed || null };
}

/**
 * The harness Shephrd's own background agents (the prompt parser, the Workspace profiler) run on: the PA's choice
 * when it is installed, otherwise the first installed. Throws an `AcpxError` when acpx or every harness is missing.
 */
export function backgroundHarness(): PaAgent {
  if (!which('acpx')) throw new AcpxError("acpx isn't installed, or isn't on the shephrd server's PATH.", 'missing');
  const chosen = readSettings(path.join(config.dataDir, 'pa', 'settings.json')).agent ?? primaryPaHarness();
  const installed = detectAgents();
  const agent = installed.includes(chosen) ? chosen : installed[0];
  if (!agent) throw new AcpxError('None of the PA harnesses (Claude Code, Codex, Devin) is installed where the shephrd server can find it.', 'missing');
  return agent;
}
