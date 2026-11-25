import fs from 'node:fs';
import path from 'node:path';
import type { LoadLevel, LoadThresholds, MemoryPressure, PaneLoad, ThermalState } from '@shephrd/shared';
import { config } from '../config.ts';

/**
 * The load guard's policy, pure: what level a sample is at, and how the level moves with hysteresis.
 *
 * - `classify(sample, t, 'enter')` is the level a sample reaches on the way up: load per core over `busyPerCore` /
 *   `overloadedPerCore`, memory pressure warn / critical, thermal fair / serious+, free disk under `diskCriticalBytes`.
 * - `classify(sample, t, 'exit')` is the level it is still at on the way down: the lower `*ExitPerCore` thresholds, so a
 *   load hovering at the line doesn't flap.
 * - `step(state, sample, t)`: up needs `riseSamples` samples in a row at the higher level, down needs `calmSamples` in a
 *   row under the exit threshold, and goes down to what the exit test says (overloaded can drop straight to ok).
 */

export const DEFAULT_THRESHOLDS: LoadThresholds = {
  busyPerCore: 0.75,
  busyExitPerCore: 0.55,
  overloadedPerCore: 1.25,
  overloadedExitPerCore: 0.9,
  diskCriticalBytes: 3 * 1024 ** 3,
  diskCardBytes: 10 * 1024 ** 3,
  riseSamples: 2,
  calmSamples: 3,
  pauseMinCpu: 40,
  maxPaused: 4,
  maxSimulators: 1,
  orphanMinAgeSec: 30 * 60,
  orphanMinCpu: 25,
};

/** `<dataDir>/load-guard.json`: any of `LoadThresholds`, plus `"enabled": false` to watch without pausing or queueing. */
export const settingsFile = () => path.join(config.dataDir, 'load-guard.json');

export interface GuardSettings {
  thresholds: LoadThresholds;
  /** Pause, redirect and queue (true by default). False: the guard only watches and reports. */
  enabled: boolean;
}

/** Merges the file over the defaults; a missing or broken file (or a non-number value) keeps the defaults. */
export function readSettings(raw: string | null): GuardSettings {
  const thresholds = { ...DEFAULT_THRESHOLDS };
  let enabled = process.env.SHEPHRD_LOAD_GUARD !== '0';
  if (!raw) return { thresholds, enabled };
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    for (const k of Object.keys(thresholds) as (keyof LoadThresholds)[]) {
      const v = j[k];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) thresholds[k] = v;
    }
    if (typeof j.enabled === 'boolean') enabled = j.enabled && enabled;
  } catch {
    // A half-written file: keep the defaults until it parses.
  }
  return { thresholds, enabled };
}

/** Read `load-guard.json` again only when its mtime changes (one `stat` per sample). */
export function settingsReader(file = settingsFile()) {
  let mtime = -1;
  let cached = readSettings(null);
  return (): GuardSettings => {
    let m = 0;
    try {
      m = fs.statSync(file).mtimeMs;
    } catch {
      m = 0;
    }
    if (m !== mtime) {
      mtime = m;
      cached = readSettings(m ? fs.readFileSync(file, 'utf8') : null);
    }
    return cached;
  };
}

/** The numbers one sample gives the policy. */
export interface LoadSample {
  load1: number;
  cores: number;
  memory: MemoryPressure | null;
  thermal: ThermalState | null;
  diskFreeBytes: number;
}

const RANK: Record<LoadLevel, number> = { ok: 0, busy: 1, overloaded: 2 };
export const rank = (l: LoadLevel) => RANK[l];

const gb = (b: number) => `${(b / 1024 ** 3).toFixed(1)} GB`;

/** The level a sample is at, and why, against the enter thresholds (on the way up) or the exit ones (on the way down). */
export function classify(s: LoadSample, t: LoadThresholds, mode: 'enter' | 'exit'): { level: LoadLevel; reasons: string[] } {
  const perCore = s.cores > 0 ? s.load1 / s.cores : 0;
  const over: string[] = [];
  const busy: string[] = [];
  const load = `load ${perCore.toFixed(1)}×/core`;
  if (perCore >= (mode === 'enter' ? t.overloadedPerCore : t.overloadedExitPerCore)) over.push(load);
  else if (perCore >= (mode === 'enter' ? t.busyPerCore : t.busyExitPerCore)) busy.push(load);
  if (s.memory === 'critical') over.push('memory pressure critical');
  else if (s.memory === 'warn') busy.push('memory pressure high');
  if (s.thermal === 'serious' || s.thermal === 'critical') over.push(`thermal ${s.thermal}`);
  else if (s.thermal === 'fair') busy.push('thermal fair');
  if (s.diskFreeBytes > 0 && s.diskFreeBytes < t.diskCriticalBytes) over.push(`disk ${gb(s.diskFreeBytes)} free`);
  if (over.length) return { level: 'overloaded', reasons: over };
  if (busy.length) return { level: 'busy', reasons: busy };
  return { level: 'ok', reasons: [] };
}

export interface PolicyState {
  level: LoadLevel;
  since: number;
  /** Samples in a row above the current level (toward `pending`). */
  up: number;
  /** Samples in a row under the current level's exit threshold. */
  down: number;
  reasons: string[];
}

export const initialPolicy = (now: number): PolicyState => ({ level: 'ok', since: now, up: 0, down: 0, reasons: [] });

/** One sample's move. Returns the new state; `changed` when the level moved. */
export function step(prev: PolicyState, s: LoadSample, t: LoadThresholds, now: number): PolicyState & { changed: boolean } {
  const enter = classify(s, t, 'enter');
  const exit = classify(s, t, 'exit');
  if (rank(enter.level) > rank(prev.level)) {
    const up = prev.up + 1;
    if (up >= Math.max(1, t.riseSamples)) return { level: enter.level, since: now, up: 0, down: 0, reasons: enter.reasons, changed: true };
    return { ...prev, up, down: 0, changed: false };
  }
  if (rank(exit.level) < rank(prev.level)) {
    const down = prev.down + 1;
    if (down >= Math.max(1, t.calmSamples)) return { level: exit.level, since: now, up: 0, down: 0, reasons: exit.reasons, changed: true };
    return { ...prev, up: 0, down, changed: false };
  }
  // Holding: keep the level, refresh why (the exit test's reasons are the ones still true at this level).
  return { ...prev, up: 0, down: 0, reasons: exit.level === prev.level ? exit.reasons : prev.reasons, changed: false };
}

/** The panes to pause: heavy ones over `pauseMinCpu`, heaviest first, at most `maxPaused`, never one already paused. */
export function pickPause(panes: PaneLoad[], alreadyPaused: Set<string>, t: LoadThresholds): string[] {
  const room = Math.max(0, t.maxPaused - alreadyPaused.size);
  return panes
    .filter((p): p is PaneLoad & { paneId: string } => !!p.paneId && p.cpu >= t.pauseMinCpu && !alreadyPaused.has(p.paneId))
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, room)
    .map((p) => p.paneId);
}

/** Exact texts sent through herdr (`systemTurn('shephrd', …)` adds the `[shephrd]` tag). */
export const PAUSE_TEXT = (reasons: string[]) =>
  `The Mac is overloaded: pause heavy work (builds, tests, simulators) until I say resume.${reasons.length ? ` (${reasons.join(', ')})` : ''} Let a build that is almost done finish, then hold: no new swift build / swift test / xcodebuild, no simulator, no new Workers. Reading and writing code is fine meanwhile.`;
export const REDIRECT_TEXT = (reasons: string[]) =>
  `The Mac is overloaded${reasons.length ? ` (${reasons.join(', ')})` : ''}: switch to lighter work until I say resume. Run one test target instead of the whole suite, no parallel builds (one build at a time), no second simulator, and don't launch new Workers.`;
export const RESUME_TEXT = 'Load is back to normal: resume. Keep builds and test runs one at a time.';
export const PAUSE_ALL_TEXT = 'The user paused all agents: pause heavy work (builds, tests, simulators) until I say resume. No new builds, test runs, simulators or Workers; reading and writing code is fine.';
