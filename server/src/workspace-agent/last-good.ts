import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * The last orchestrator config a Workspace agent actually ran a turn on (docs/plans/live-agent-config.md): both setting
 * files, copied whole. A start on a newly saved config that fails before its first good turn restores this copy, so the
 * agent lands back on the config that worked. Files are 0600 like the originals (the model file holds a token).
 */

const FILES = ['orchestrator-harness.json', 'orchestrator-model.json'] as const;
const dir = () => path.join(config.dataDir, 'orchestrator-last-good');
/** The good config before the current one: what "Revert" goes back to once a switched-to config has failed later. */
const prevDir = () => path.join(config.dataDir, 'orchestrator-previous-good');

/** What the setting files say right now, a file that is absent as null. */
function readCurrent(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of FILES) {
    try { out[f] = fs.readFileSync(path.join(config.dataDir, f), 'utf8'); } catch { out[f] = null; }
  }
  return out;
}

/** True when the setting files differ from the saved last-good copy (or there is none). */
export function differsFromGood(): boolean {
  const cur = readCurrent();
  return FILES.some((f) => {
    try { return fs.readFileSync(path.join(dir(), f), 'utf8') !== cur[f]; } catch { return cur[f] !== null; }
  });
}

export function hasGood(): boolean {
  return fs.existsSync(dir());
}

function copyFiles(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const f of FILES) {
    const src = path.join(from, f);
    const target = path.join(to, f);
    if (!fs.existsSync(src)) { fs.rmSync(target, { force: true }); continue; }
    fs.writeFileSync(`${target}.tmp`, fs.readFileSync(src), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  }
}

/** A turn finished on the current config: it is the last good one, and the one it replaced is kept for Revert. */
export function recordGood(): void {
  const cur = readCurrent();
  if (hasGood() && differsFromGood()) copyFiles(dir(), prevDir());
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  for (const f of FILES) {
    const target = path.join(dir(), f);
    const text = cur[f];
    if (text == null) { fs.rmSync(target, { force: true }); continue; }
    fs.writeFileSync(`${target}.tmp`, text, { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  }
}

/** Put the last-good copy back. False when nothing was ever recorded. */
export function restoreGood(): boolean {
  if (!hasGood()) return false;
  copyFiles(dir(), config.dataDir);
  return true;
}

/** There is an earlier good config to go back to. */
export function hasPrevious(): boolean {
  return fs.existsSync(prevDir());
}

/**
 * One-click Revert: the earlier good config becomes current and the last good one. False when there is none. The
 * conversation is handed over like any other switch (the caller reconfigures the agents).
 */
export function revertToPrevious(): boolean {
  if (!hasPrevious()) return false;
  copyFiles(prevDir(), config.dataDir);
  copyFiles(prevDir(), dir());
  fs.rmSync(prevDir(), { recursive: true, force: true });
  return true;
}
