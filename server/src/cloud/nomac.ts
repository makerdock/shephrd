import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { NomacInfo } from '@shephrd/shared';
import type { BoxProvider } from './provider.ts';
import { redact, secretNames } from './secrets.ts';

/**
 * NoMac (cloud Macs, `docs/nomac.md`) for Swift work. The CLI and its key live on the machine running this server
 * (`nomac login` / Settings → NoMac: `~/.nomac/credentials.json`, or `NOMAC_API_KEY`).
 *
 * - A **local** Worker or Session gets it for free; its brief says to read `docs/nomac.md` (`nomacFooter`).
 * - **Every box** gets it too, automatically: when a box starts (`lifecycle.ts`), `syncNomacSecret` saves the key as an
 *   Instabox Secret (`NOMAC_API_KEY`, allowed only on `nomac.app`) with the provider's `putSecret` (stdin, never argv),
 *   the Secret is attached to the box by name like `GH_TOKEN` (the box sees a placeholder that Instabox's egress proxy
 *   swaps on requests to that host, so `nomac` finds `NOMAC_API_KEY` and needs no login), and prework installs the CLI
 *   (`ensureNomacScript`). Only a fingerprint of the key is remembered (to re-save when it changes); Shephrd never
 *   prints or logs the key, and it is never in a script, env or the repo.
 */

const run = promisify(execFile);

/** The hosts the NoMac key may be used against: the API the CLI talks to (`NOMAC_API_URL`, default `https://nomac.app`). */
export const NOMAC_HOSTS = ['nomac.app'];

/** The key on this machine, from the environment or the CLI's credentials file; null when NoMac isn't signed in. */
export function readNomacKey(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  if (env.NOMAC_API_KEY?.trim()) return env.NOMAC_API_KEY.trim();
  try {
    const k = (JSON.parse(fs.readFileSync(path.join(home, '.nomac', 'credentials.json'), 'utf8')) as { api_key?: unknown }).api_key;
    return typeof k === 'string' && k.trim() ? k.trim() : null;
  } catch {
    return null;
  }
}

/** Whether a box gets NoMac: the Secret's name. */
export const nomacSecret = (env: NodeJS.ProcessEnv = process.env) => secretNames(env).nomac;

/**
 * What the last sync did: `fp` is the key it saved (or found saved), `ok` whether boxes get NoMac (null: not tried since
 * this server started), `reason` why not, and `at` when a failure was seen (retried after `RETRY_MS`, not on every box).
 */
const synced: { fp: string; ok: boolean | null; reason: string | null; at: number } = { fp: '', ok: null, reason: null, at: 0 };
const RETRY_MS = 10 * 60_000;
const fingerprint = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);

/**
 * Make NoMac's key available to boxes as the Instabox Secret `name`: save it when it is new or changed since this
 * server last did. Instabox refuses Secret writes from an API key (exit 3, "no permission"), so when saving fails a
 * Secret of that name already allowed on `nomac.app` (added in the Instabox dashboard, or by an earlier sign-in) is
 * used instead. Returns the Secret's name to attach to the box, or null when there is no key here, the provider can't
 * hold Secrets, or neither worked (logged without the key, with what to do; `nomacBoxes()` says why).
 */
export async function syncNomacSecret(provider: Pick<BoxProvider, 'putSecret' | 'hasSecret'>, name: string, key: string | null = readNomacKey(), now = Date.now()): Promise<string | null> {
  if (!key || !provider.putSecret) return null;
  const fp = fingerprint(key);
  if (synced.fp === fp) {
    if (synced.ok) return name;
    if (now - synced.at < RETRY_MS) return null;
  }
  try {
    await provider.putSecret(name, key, NOMAC_HOSTS);
    Object.assign(synced, { fp, ok: true, reason: null, at: now });
    return name;
  } catch (err) {
    const why = redact((err as Error).message).replaceAll(key, '[redacted]');
    if (await provider.hasSecret?.(name, NOMAC_HOSTS).catch(() => false)) {
      Object.assign(synced, { fp, ok: true, reason: null, at: now });
      return name;
    }
    const reason = `NoMac's key couldn't be saved as the Instabox Secret ${name} (${why}). Instabox refuses Secret writes from an API key: run \`instabox login\` once on this machine, or add the Secret ${name} for host ${NOMAC_HOSTS.join(', ')} in the Instabox dashboard`;
    Object.assign(synced, { fp, ok: false, reason, at: now });
    console.error(`[cloud] ${reason}`);
    return null;
  }
}

/** Whether boxes get NoMac, from the last sync: `ok` null until one was tried since this server started. */
export const nomacBoxes = () => ({ ok: synced.ok, reason: synced.reason });

/** Test hook: forget what was synced. */
export const resetNomacSync = () => void Object.assign(synced, { fp: '', ok: null, reason: null, at: 0 });

/** Bash for prework: the NoMac CLI in the box (the snapshot may have it). Best effort; Swift work can't start without it. */
export function ensureNomacScript(): string {
  return `if ! command -v nomac >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  echo 'prework: installing the NoMac CLI' >&2
  npm install -g --silent @nomac/cli >/dev/null 2>&1 || echo 'warning: the NoMac CLI did not install' >&2
fi
`;
}

/** What a Worker's brief says about NoMac when its task is Apple work. */
export const nomacFooter = (where: 'box' | 'local') =>
  [
    '',
    '',
    '---',
    where === 'box'
      ? 'This task needs macOS tooling (Swift, Xcode, the simulator). This Linux box cannot run it: use NoMac, a cloud Mac. The `nomac` CLI is installed and its key is attached as a Secret (`NOMAC_API_KEY` holds a placeholder, so `nomac` works with no login; never print or write it). Read `docs/nomac.md` and follow it: `nomac start --max-cost 2 --max-duration 3600`, `nomac sync .`, `nomac exec --wait 600 -- bash -c \'cd mac && swift build\'`, and `nomac stop` when done (billing runs until then).'
      : 'This task needs macOS tooling (Swift, Xcode, the simulator). If this machine is not a Mac, use NoMac, a cloud Mac: the `nomac` CLI is signed in here. Read `docs/nomac.md` and follow it (`nomac start --max-cost 2 --max-duration 3600`, `nomac sync .`, `nomac exec …`, and `nomac stop` when done).',
  ].join('\n');

const cache = new Map<string, { at: number; v: NomacInfo | null }>();
const TTL_MS = 30_000;

/** Whether the NoMac CLI has a key on this machine. */
export const nomacSignedIn = (env: NodeJS.ProcessEnv = process.env, home = os.homedir()) => readNomacKey(env, home) !== null;

/** Parse `nomac status` for a running Mac: `{active, machine}`. A stopped Mac, or "No Mac in this folder", is not active. */
export function parseNomacStatus(out: string): { active: boolean; machine: string | null } {
  if (!out.trim() || /No Mac in this folder|stopped|not running/i.test(out)) return { active: false, machine: null };
  if (!/\brunning\b|\bready\b|\bactive\b/i.test(out)) return { active: false, machine: null };
  return { active: true, machine: /\b((?:ses|mac|nm)_[\w-]+)\b/.exec(out)?.[1] ?? null };
}

/**
 * NoMac's state for a Workspace folder, cached for 30 s (the fleet snapshot is built often). Null when it isn't set up
 * here. `nomac status` is per folder; a failing CLI reads as "not active", never an error.
 */
export async function nomacInfo(cwd: string | null, exec: (cwd: string) => Promise<string> = defaultStatus, signedIn = nomacSignedIn(), force = false): Promise<NomacInfo | null> {
  if (!signedIn) return null;
  const key = cwd ?? '';
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.v;
  const st = cwd ? parseNomacStatus(await exec(cwd).catch(() => '')) : { active: false, machine: null };
  const v: NomacInfo = { signedIn: true, ...st, inBoxes: synced.ok === true };
  cache.set(key, { at: Date.now(), v });
  return v;
}

const defaultStatus = (cwd: string) => run('nomac', ['status'], { cwd, timeout: 8000 }).then((r) => r.stdout);

/**
 * `nomacInfo` for code that can't wait (building the fleet snapshot): the last reading at once, and a refresh started in
 * the background when it is stale; `onChange` runs when the refreshed reading differs, so the state is republished.
 */
export function nomacPeek(cwd: string | null, onChange: () => void, exec?: (cwd: string) => Promise<string>, signedIn = nomacSignedIn()): NomacInfo | null {
  if (!signedIn) return null;
  const key = cwd ?? '';
  const hit = cache.get(key);
  if (!hit || Date.now() - hit.at >= TTL_MS) {
    const before = hit?.v;
    void nomacInfo(cwd, exec, signedIn, true).then((v) => v && (before?.active !== v.active || before?.machine !== v.machine) && onChange());
  }
  return hit ? { ...hit.v!, inBoxes: synced.ok === true } : { signedIn: true, active: false, machine: null, inBoxes: synced.ok === true };
}
