import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

/**
 * Settings → Instabox, in `<dataDir>/instabox.json`. No credential is ever in it: the sign-in is the `instabox` CLI's own
 * and the tokens are Instabox Secrets. Read on every use, so a change applies to the next spawn.
 */

/** The box the account's plan allows, when it isn't Shephrd's usual 2 vCPU / 4 GiB with a 10 min idle pause. */
export interface BoxPlan {
  vcpus: number;
  memMib: number;
  autoSuspendMin: number;
}

export interface InstaboxPrefs {
  enabled: boolean;
  /** Null: the environment's cap, else the default (`caps.ts`). */
  maxBoxes: number | null;
  dailyUsd: number | null;
  plan: BoxPlan | null;
}

export const MAX_BOXES = 50;
export const MAX_DAILY_USD = 500;

const file = () => path.join(config.dataDir, 'instabox.json');
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;

export const validMaxBoxes = (v: unknown): v is number => isInt(v) && v <= MAX_BOXES;
export const validDailyUsd = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_DAILY_USD;

export function readInstaboxPrefs(): InstaboxPrefs {
  let raw: Partial<InstaboxPrefs> = {};
  try {
    raw = (JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<InstaboxPrefs> | null) ?? {};
  } catch {
    // No file yet, or a torn one: off.
  }
  const p = raw.plan;
  return {
    enabled: raw.enabled === true,
    maxBoxes: validMaxBoxes(raw.maxBoxes) ? raw.maxBoxes : null,
    dailyUsd: validDailyUsd(raw.dailyUsd) ? raw.dailyUsd : null,
    plan: p && isInt(p.vcpus) && isInt(p.memMib) && isInt(p.autoSuspendMin) ? { vcpus: p.vcpus, memMib: p.memMib, autoSuspendMin: p.autoSuspendMin } : null,
  };
}

export function writeInstaboxPrefs(patch: Partial<InstaboxPrefs>): void {
  const next = { ...readInstaboxPrefs(), ...patch };
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file());
}
