/**
 * `nomac_key`: a running box asks for NoMac's key. A box made while NoMac spend was over the daily cap has none (prework
 * wrote the reason to `~/.shephrd/nomac-status`); after the 00:00 UTC reset it can ask again instead of being closed and
 * reopened. The box never connects to the Mac: this runs from the bridge as a `call` (`calls.ts`), which `guard.ts` and
 * `scope.ts` judge like any other. The reply never holds the key.
 *
 * Granted only when all of these hold, checked now: this server has a key; credit and the daily cap allow it
 * (`nomacWithinCap`, the same check a new box gets); the Session's own words are Swift/Xcode work: `appleWork`
 * (`worker-runner.ts`) is run again on the title and request text recorded at spawn (`recordBoxTask`), so a pure-server box
 * can't pull a key. The stored `needsMac` flag is not used: a box with no key was started with it false (a true one with no
 * key is refused at spawn), which is exactly the box that needs this. The classifier's reason is logged with every answer.
 * A grant writes `NOMAC_API_KEY` into the box's `~/.config/shephrd/env` (0600; what `request_secret` does) and `ok` into
 * `nomac-status`. A refusal rewrites `nomac-status` with the reason and the reset time.
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { APP_META, SESSION_META } from './lifecycle.ts';
import { appleWork } from './worker-runner.ts';
import { BOX_ENV_PATH, writeBoxEnv } from './envwrite.ts';
import { type NomacRunner, type NomacSpendDeps, liveNomacSpend, nextNomacReset, nomacWithinCap, readNomacKey, realNomac } from './nomac.ts';
import { nomacStatusScript } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

const TASK_MAX_TEXT = 4000;
const TASK_KEEP = 200;
const tasksFile = () => path.join(config.dataDir, 'cloud', 'box-tasks.json');
type Tasks = Record<string, { title: string; text: string }>;
const readTasks = (): Tasks => {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(tasksFile(), 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Tasks) : {};
  } catch {
    return {};
  }
};

/** Remember a Session's title and the user's own words (never the composed brief) under its key, for a later `nomac_key` ask. Newest 200 kept. */
export function recordBoxTask(sessionId: string, title: string, text: string): void {
  try {
    const all = readTasks();
    delete all[sessionId];
    all[sessionId] = { title: title.slice(0, 300), text: text.slice(0, TASK_MAX_TEXT) };
    const kept = Object.fromEntries(Object.entries(all).slice(-TASK_KEEP));
    fs.mkdirSync(path.dirname(tasksFile()), { recursive: true });
    fs.writeFileSync(tasksFile(), JSON.stringify(kept), { mode: 0o600 });
  } catch (err) {
    console.error('[cloud] could not record the task text for nomac_key:', (err as Error).message);
  }
}

/** A box's repeated asks inside this window get the last answer, so a loop can't hammer `nomac whoami`. */
export const GRANT_COOLDOWN_MS = 60_000;

/**
 * Boxes without a key (made over the cap, or refused over it): `regrantWaitingBoxes` walks them when the cap is raised.
 * Kept in `<dataDir>/cloud/nomac-waiting.json` (ids only) so a restart does not forget them; pruned to live boxes there.
 */
const waitingFile = () => path.join(config.dataDir, 'cloud', 'nomac-waiting.json');
const readWaiting = (): string[] => {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(waitingFile(), 'utf8'));
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const writeWaiting = (ids: string[]) => {
  try {
    fs.mkdirSync(path.dirname(waitingFile()), { recursive: true });
    fs.writeFileSync(waitingFile(), JSON.stringify(ids.slice(-200)), { mode: 0o600 });
  } catch (err) {
    console.error('[cloud] could not record the keyless box:', (err as Error).message);
  }
};
export function markNomacWaiting(boxId: string): void {
  const ids = readWaiting();
  if (!ids.includes(boxId)) writeWaiting([...ids, boxId]);
}
const clearWaiting = (boxId: string) => {
  const ids = readWaiting();
  if (ids.includes(boxId)) writeWaiting(ids.filter((x) => x !== boxId));
};

export type NomacGrant = { granted: true; path: string } | { granted: false; reason: string; resetsAt?: string; capDecision?: true };

export interface GrantDeps {
  runner?: NomacRunner;
  spend?: NomacSpendDeps;
  key?: string | null;
  now?: () => number;
  /** The recorded title and text of a Session (default: `recordBoxTask`'s file). */
  task?: (sessionId: string) => { title: string; text: string } | undefined;
}

const last = new Map<string, { at: number; out: NomacGrant }>();
/** Test hook. */
export const resetNomacGrants = () => last.clear();

const refuse = (reason: string, resetsAt?: string, capDecision?: boolean): NomacGrant => ({ granted: false, reason, ...(resetsAt ? { resetsAt } : {}), ...(capDecision ? { capDecision: true as const } : {}) });

export async function grantNomacKey(provider: BoxProvider, boxId: string, deps: GrantDeps = {}): Promise<NomacGrant> {
  const now = (deps.now ?? Date.now)();
  const prev = last.get(boxId);
  if (prev && now - prev.at < GRANT_COOLDOWN_MS) return prev.out;
  const out = await decide(provider, boxId, deps, now);
  last.set(boxId, { at: now, out });
  return out;
}

async function decide(provider: BoxProvider, boxId: string, deps: GrantDeps, now: number): Promise<NomacGrant> {
  const key = deps.key === undefined ? readNomacKey() : deps.key;
  const scrub = (m: string) => redact(key ? m.replaceAll(key, '[redacted]') : m);
  try {
    const box = (await provider.list({ [APP_META]: '1' })).find((b) => b.id === boxId);
    const sid = box?.meta[SESSION_META];
    const task = sid ? (deps.task ?? ((k) => readTasks()[k]))(sid) : undefined;
    const verdict = task ? appleWork(task.title, task.text) : null;
    console.log(`[cloud] nomac_key box=${boxId}: ${verdict ? (verdict.apple ? `Swift/Xcode work (${verdict.evidence})` : 'not Swift/Xcode work') : 'no recorded task text'}`);
    if (!verdict?.apple) return refuse(verdict ? 'this Session is not Swift/Xcode work (judged from its title and request), so its box gets no NoMac key' : "this box has no recorded task text (made before nomac_key existed), so it can't be judged as Swift/Xcode work");
    if (!key) return refuse('this Shephrd server has no NoMac key: run `nomac login` on it (or set NOMAC_API_KEY)');
    const cap = await nomacWithinCap(deps.runner ?? realNomac, deps.spend ?? liveNomacSpend, now);
    console.log(`[cloud] nomac_key box=${boxId}: ${cap.ok ? 'cap allows, key granted' : 'refused, over the cap or low credit'}`);
    if (!cap.ok) {
      // Over the cap (not low credit): the one way forward is a cap decision, never a key request.
      const overCap = /daily cap/.test(cap.reason);
      const reason = scrub(overCap ? `Never ask the user for NOMAC_API_KEY (this server holds it): run \`nomac-grant.sh --cap\` to raise the cap decision. ${cap.reason}` : cap.reason);
      await provider.exec(boxId, nomacStatusScript(reason), { timeoutMs: 30_000 }).catch(() => undefined);
      markNomacWaiting(boxId);
      return refuse(reason, nextNomacReset(now).toISOString(), overCap);
    }
    await writeBoxEnv(provider, boxId, 'NOMAC_API_KEY', key);
    await provider.exec(boxId, nomacStatusScript(null), { timeoutMs: 30_000 }).catch(() => undefined);
    clearWaiting(boxId);
    return { granted: true, path: BOX_ENV_PATH };
  } catch (err) {
    return refuse(scrub(`NoMac's key could not be put on the box (${(err as Error).message})`));
  }
}

/** Forget a box's cached answer, so the next grant is a fresh check (the cap just changed). */
export const forgetNomacGrant = (boxId: string) => void last.delete(boxId);

/**
 * The cap was raised: grant the key to every box still waiting for one. Each goes through `grantNomacKey` (key, credit,
 * cap, Swift/Xcode judgement), so a box that is refused for another reason stays refused. Never throws; the key is never logged.
 */
export async function regrantWaitingBoxes(provider: BoxProvider, deps: GrantDeps = {}): Promise<{ granted: string[]; refused: string[] }> {
  const out = { granted: [] as string[], refused: [] as string[] };
  let live: Set<string>;
  try {
    live = new Set((await provider.list({ [APP_META]: '1' })).map((b) => b.id));
  } catch (err) {
    console.error('[cloud] nomac regrant: could not list boxes:', (err as Error).message);
    return out;
  }
  const waiting = readWaiting();
  writeWaiting(waiting.filter((id) => live.has(id)));
  const ids = waiting.filter((id) => live.has(id));
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      forgetNomacGrant(id);
      const g = await grantNomacKey(provider, id, deps).catch(() => null);
      (g?.granted ? out.granted : out.refused).push(id);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  console.log(`[cloud] nomac regrant: ${out.granted.length} of ${ids.length} waiting boxes granted${out.refused.length ? `, refused: ${out.refused.join(', ')}` : ''}`);
  return out;
}
