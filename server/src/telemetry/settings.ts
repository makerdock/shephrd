import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Telemetry settings: `<dataDir>/telemetry.json`, server-side only (no wire type, nothing in the apps). `SHEPHRD_TELEMETRY=0`
 * turns capture off whatever the file says. Retention is per project: the newest `keepSessions` Sessions, none older than `keepDays`.
 */
export interface TelemetrySettings {
  enabled: boolean;
  keepSessions: number;
  keepDays: number;
}

export const DEFAULT_TELEMETRY_SETTINGS: TelemetrySettings = { enabled: true, keepSessions: 500, keepDays: 90 };

const file = () => path.join(config.dataDir, 'telemetry.json');

const positive = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.floor(v) : fallback);

export function readTelemetrySettings(): TelemetrySettings {
  let raw: Partial<TelemetrySettings> = {};
  try {
    raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<TelemetrySettings>;
  } catch {
    // missing or torn: the defaults
  }
  const d = DEFAULT_TELEMETRY_SETTINGS;
  return {
    enabled: process.env.SHEPHRD_TELEMETRY === '0' ? false : raw.enabled !== false,
    keepSessions: positive(raw.keepSessions, d.keepSessions),
    keepDays: positive(raw.keepDays, d.keepDays),
  };
}

export function writeTelemetrySettings(patch: Partial<TelemetrySettings>): TelemetrySettings {
  let current: Partial<TelemetrySettings> = {};
  try {
    current = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<TelemetrySettings>;
  } catch {
    // start from the defaults
  }
  const next = { ...DEFAULT_TELEMETRY_SETTINGS, ...current, ...patch };
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file());
  return readTelemetrySettings();
}
