import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import type { Machine, NomacInfo } from '@shephrd/shared';
import { config } from '../config.ts';
import { SpendTracker } from './instabox.ts';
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

export interface NomacResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `nomac <args>`; rejects with `code: 'ENOENT'` when the CLI isn't installed. Injectable, so tests fake the CLI. */
export type NomacRunner = (args: string[]) => Promise<NomacResult>;

const CLI_TIMEOUT_MS = 8000;

export const realNomac: NomacRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile('nomac', args, { timeout: CLI_TIMEOUT_MS, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:${process.env.HOME ?? ''}/.local/bin:/opt/homebrew/bin:/usr/local/bin` } }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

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
    // A write failed before: the Secret may have been added in the dashboard since. Look first, so a present Secret ends the retries.
    if (await provider.hasSecret?.(name, NOMAC_HOSTS).catch(() => false)) {
      Object.assign(synced, { fp, ok: true, reason: null, at: now });
      return name;
    }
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

export interface NomacVerdict {
  /** The Instabox Secret to attach to the box, or null. */
  secret: string | null;
  /** Why the box has no NoMac key (secret-free, redacted); null when it does. */
  reason: string | null;
}

/**
 * Whether one more box gets NoMac, and if not, why: no key here, the provider can't hold Secrets, credit or the daily cap,
 * or the Secret couldn't be saved. `syncNomacSecret` and `nomacWithinCap` decide; this only names the reason, so a box (and
 * a Swift Session's spawn) can say it instead of silently going without. Never throws, never contains the key.
 */
export async function nomacForBox(provider: Pick<BoxProvider, 'putSecret' | 'hasSecret'>, name: string, runner: NomacRunner = realNomac, spend: NomacSpendDeps = liveNomacSpend, key: string | null = readNomacKey()): Promise<NomacVerdict> {
  const no = (reason: string): NomacVerdict => ({ secret: null, reason: redact(key ? reason.replaceAll(key, '[redacted]') : reason) });
  try {
    if (!key) return no('this Shephrd server has no NoMac key: run `nomac login` on it (or set NOMAC_API_KEY)');
    if (!provider.putSecret) return no('the box provider cannot hold Secrets');
    const cap = await nomacWithinCap(runner, spend);
    if (!cap.ok) return no(cap.reason);
    const secret = await syncNomacSecret(provider, name, key);
    return secret ? { secret, reason: null } : no(nomacBoxes().reason ?? "NoMac's key could not be attached to the box as an Instabox Secret");
  } catch (err) {
    return no(`NoMac's key could not be prepared for the box (${(err as Error).message})`);
  }
}

/** Whether boxes get NoMac, from the last sync: `ok` null until one was tried since this server started. */
export const nomacBoxes = () => ({ ok: synced.ok, reason: synced.reason });

/** Test hook: forget what was synced. */
export const resetNomacSync = () => void Object.assign(synced, { fp: '', ok: null, reason: null, at: 0 });

/**
 * The `nomac` shim a box gets (installed in front of the real CLI by `ensureNomacScript`). It runs the real `nomac`
 * unchanged; after a successful `start` / `attach` it reads the Mac's id from `nomac status --json` and appends one
 * `nomac_started` call to the outbox, so Shephrd can tell the Machines page which Session started the Mac
 * (`machines/nomac-macs.ts`). Best effort: a failure here never changes the command's output or exit code.
 */
export const NOMAC_SHIM = String.raw`#!/bin/bash
self="$(readlink -f "$0")"
real=""
IFS=:
for d in $PATH; do
  c="$d/nomac"
  if [ -x "$c" ] && [ "$(readlink -f "$c")" != "$self" ]; then real="$c"; break; fi
done
unset IFS
[ -n "$real" ] || { echo 'nomac: the CLI is not installed' >&2; exit 127; }
"$real" "$@"
rc=$?
if [ $rc -eq 0 ] && { [ "$1" = start ] || [ "$1" = attach ]; } && [ -d "$HOME/.shephrd" ]; then
  ( id="$("$real" status --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const i=JSON.parse(s).session.id;if(/^[A-Za-z0-9_-]{1,64}$/.test(i))console.log(i)}catch{}})' 2>/dev/null)"
    [ -n "$id" ] && node -e 'const id=process.argv[1];require("fs").appendFileSync(process.env.HOME+"/.shephrd/outbox.jsonl",JSON.stringify({id:Date.now()+"-"+Math.random().toString(36).slice(2,10),v:1,ts:Date.now(),kind:"call",tool:"nomac_started",args:{mac:id}})+"\n")' "$id" ) >/dev/null 2>&1 || true
fi
exit $rc
`;

/** Bash for prework: the NoMac CLI in the box (the snapshot may have it), for every box whether or not it got the key. Best effort; `mac/scripts/nomac-check.sh` reports a miss. */
export function ensureNomacScript(): string {
  return `export PATH="$HOME/.local/bin:$PATH"
if ! command -v nomac >/dev/null 2>&1 && command -v npm >/dev/null 2>&1; then
  echo 'prework: installing the NoMac CLI' >&2
  npm install -g --silent @nomac/cli >/dev/null 2>&1 || npm install -g --silent --prefix "$HOME/.local" @nomac/cli >/dev/null 2>&1 || echo 'warning: the NoMac CLI did not install' >&2
fi
if command -v nomac >/dev/null 2>&1 && ! grep -q nomac_started "$(command -v nomac)" 2>/dev/null; then
  cat > "$HOME/.nomac-shim" <<'SHEPHRD_NOMAC_SHIM'
${NOMAC_SHIM}SHEPHRD_NOMAC_SHIM
  chmod +x "$HOME/.nomac-shim"
  (sudo -n install -m 0755 "$HOME/.nomac-shim" /usr/local/bin/nomac 2>/dev/null || { mkdir -p "$HOME/.local/bin" && install -m 0755 "$HOME/.nomac-shim" "$HOME/.local/bin/nomac"; }) || true
  rm -f "$HOME/.nomac-shim"
fi
`;
}

/**
 * What a Worker's brief says about NoMac when its task is Apple work. The rules are the ones in `docs/nomac.md`: one batched
 * run near the end, only the relevant tests, and everything else (finding or waiting for the one shared Mac, the Session's
 * lease on it, its own folder, stopping when the last lease is released) is `mac/scripts/nomac-run.sh`'s job, not the agent's.
 */
export const nomacFooter = (where: 'box' | 'local') =>
  [
    '',
    '',
    '---',
    where === 'box'
      ? 'This task needs macOS tooling (Swift, Xcode, the simulator). This Linux box cannot run it: use NoMac, a cloud Mac ($0.90/h, so spend it sparingly). The `nomac` CLI is installed and its key is attached as a Secret (`NOMAC_API_KEY` holds a placeholder, so `nomac` works with no login; never print or write it).'
      : 'This task needs macOS tooling (Swift, Xcode, the simulator). If this machine is not a Mac, use NoMac, a cloud Mac ($0.90/h, so spend it sparingly): the `nomac` CLI is signed in here.',
    'Read `docs/nomac.md`. First run `mac/scripts/nomac-check.sh`: `NOMAC_OK` means go ahead; anything else says why NoMac cannot be reached (report it; do not hunt for a key). The rule is: call `mac/scripts/nomac-run.sh "<command>"` and nothing else. Never run `nomac start`, `attach`, `stop`, `extend` or `sync` yourself.',
    '- Batch: write all the Swift first and use ONE run per Session, near the end, not one per commit or PR. Run only the relevant tests: `mac/scripts/nomac-run.sh "cd mac && swift test --filter <Suite>"` (skip the separate `swift build`; `swift test` builds anyway).',
    '- The helper shares one Mac between all Sessions: it attaches to the running Mac, waits for one that is starting, and starts one only when none exists. It takes your Session\'s lease on it, uploads the worktree to your own folder on the Mac (a clean tree, no other branch\'s files), runs the command, and pulls the results back.',
    '- Put everything you want back (snapshot PNGs, logs, xcresult) in the out dir `nomac-out/` (`$NOMAC_OUT` on the Mac: an absolute path, so `cd` is safe; use it as it is, never `$PWD/$NOMAC_OUT`; it is emptied at the start of every run). The helper pulls it to `./nomac-out` after the command, even when the command failed. NEVER `nomac stop` and start another Mac just to fetch files: they are deleted when the Mac stops.',
    '- Pass `--done` on your last run (`mac/scripts/nomac-run.sh --done "…"`): it releases your lease, and the Mac stops only when no other Session holds one. Never stop a Mac yourself: another Session may be using it. A forgotten lease times out after 15 minutes and the Mac stops itself when idle.',
    '- A change you can check on Linux (server, docs, shared TypeScript) never touches NoMac.',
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

/**
 * The Machines page's NoMac row (`machines/assemble.ts`): `nomac status --json` (is a Mac running), `nomac whoami` (credit
 * left) and `nomac stop`. `whoami` also prints the API key's id: only its `Mac credit:` line is parsed, and nothing it
 * prints is passed on or logged.
 */

/** `Mac credit:  $8.23 (9h 08m of Mac time)` → 8.23; null when absent. */
export function parseCredit(whoami: string): number | null {
  const m = /^\s*Mac credit:\s*\$([0-9]+(?:\.[0-9]+)?)/m.exec(whoami);
  return m ? Number(m[1]) : null;
}

/** `nomac status --json`: `{session: {...}|null, running_elsewhere: "ses_…"|null}`. */
export function parseStatus(out: string): { running: boolean; elsewhere: boolean } | null {
  try {
    const j = JSON.parse(out) as { session?: unknown; running_elsewhere?: unknown };
    if (!j || typeof j !== 'object') return null;
    const here = j.session != null && typeof j.session === 'object';
    const elsewhere = typeof j.running_elsewhere === 'string' && j.running_elsewhere !== '';
    return { running: here || elsewhere, elsewhere: !here && elsewhere };
  } catch {
    return null;
  }
}

const isMissing = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/**
 * NoMac's daily spend cap (USD, UTC day), `SHEPHRD_NOMAC_DAILY_USD` or `<dataDir>/nomac.json` (the file wins, like
 * Settings → Instabox). Default $2 of the ~$8 account credit. The credit is the meter: spent today = credit at the day's
 * first reading − credit now (a top-up resets the baseline, so it never reads as negative spend).
 */
export const DEFAULT_NOMAC_DAILY_USD = 2;
export const MAX_NOMAC_DAILY_USD = 500;
const prefsFile = () => path.join(config.dataDir, 'nomac.json');
export const validNomacCap = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_NOMAC_DAILY_USD;

const todayFile = () => path.join(config.dataDir, 'nomac-today.json');
const utcDay = (now: number | Date) => new Date(now).toISOString().slice(0, 10);

/** Today's (UTC) raised cap, or null: another day's file is ignored, so the override reverts at 00:00 UTC with no cleanup. */
export function readNomacCapToday(now: number | Date = Date.now()): number | null {
  try {
    const o = JSON.parse(fs.readFileSync(todayFile(), 'utf8')) as { day?: unknown; dailyUsd?: unknown };
    return o.day === utcDay(now) && validNomacCap(o.dailyUsd) ? o.dailyUsd : null;
  } catch {
    return null;
  }
}

/** Raise (or set) the cap for today (UTC) only. The permanent value (`nomac.json`, the Machines page) is not touched. */
export function writeNomacCapToday(dailyUsd: number, now: number | Date = Date.now()): void {
  if (!validNomacCap(dailyUsd)) throw new Error('dailyUsd must be above 0 and at most 500');
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${todayFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ day: utcDay(now), dailyUsd })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, todayFile());
}

/** The cap in force now: today's override, else `nomac.json`, else the environment, else the default. */
export function readNomacCap(env: NodeJS.ProcessEnv = process.env, now: number | Date = Date.now()): number {
  const today = readNomacCapToday(now);
  if (today !== null) return today;
  return readNomacCapBase(env);
}

/** The permanent cap (no day override): what the Machines page sets. */
export function readNomacCapBase(env: NodeJS.ProcessEnv = process.env): number {
  try {
    const v = (JSON.parse(fs.readFileSync(prefsFile(), 'utf8')) as { dailyUsd?: unknown }).dailyUsd;
    if (validNomacCap(v)) return v;
  } catch {
    // No file yet.
  }
  const e = Number(env.SHEPHRD_NOMAC_DAILY_USD);
  return env.SHEPHRD_NOMAC_DAILY_USD && validNomacCap(e) ? e : DEFAULT_NOMAC_DAILY_USD;
}

/** Save the cap, or null to go back to the environment / default. */
export function writeNomacCap(dailyUsd: number | null): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmp = `${prefsFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ dailyUsd }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, prefsFile());
}

const creditTracker = new SpendTracker(path.join(config.dataDir, 'cloud', 'nomac-spend.json'));

/** USD of NoMac credit used today (UTC), from the credit now; null when the credit is unknown. */
export const nomacSpentToday = (creditUsd: number | null, tracker: SpendTracker = creditTracker, now = new Date()) =>
  tracker.today(async () => (creditUsd == null ? null : -creditUsd), now);

export type NomacCapDecision = { ok: true; warning: string | null } | { ok: false; reason: string };

/** The next 00:00 UTC after `now`: when the daily cap's spend counter starts again. */
export function nextNomacReset(now: number | Date = Date.now()): Date {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

/** "00:00 UTC (2026-12-19T00:00:00.000Z, in 5h 12m)": when the cap resets, for a refusal's text. */
export function describeNomacReset(now: number | Date = Date.now()): string {
  const at = nextNomacReset(now);
  const mins = Math.max(1, Math.ceil((at.getTime() - new Date(now).getTime()) / 60_000));
  return `00:00 UTC (${at.toISOString()}, in ${Math.floor(mins / 60)}h ${mins % 60}m)`;
}

/** Pure cap check: at or over the cap refuses, from 80% it warns. Unknown spend isn't blocked (NoMac isn't signed in or unreadable). */
export function checkNomacCap(capUsd: number, spentToday: number | null, now: number | Date = Date.now()): NomacCapDecision {
  if (spentToday === null) return { ok: true, warning: null };
  if (spentToday >= capUsd) return { ok: false, reason: `Today's NoMac spend is about $${spentToday.toFixed(2)}, at the $${capUsd.toFixed(2)} daily cap (SHEPHRD_NOMAC_DAILY_USD, or the Machines page). No new box gets NoMac until tomorrow (UTC) or the cap is raised. The cap resets at ${describeNomacReset(now)}.` };
  return { ok: true, warning: spentToday >= capUsd * 0.8 ? `NoMac spend today is about $${spentToday.toFixed(2)} of the $${capUsd.toFixed(2)} daily cap.` : null };
}

/** Under this much credit left, one "Needs you" card says to top up (`nomacLowCard`). */
export const LOW_CREDIT_USD = 3;
/** Under this much credit left, boxes stop getting the NoMac key (`nomacWithinCap`). */
export const NO_BOXES_CREDIT_USD = 1;

/** Pure credit check: under `NO_BOXES_CREDIT_USD` refuses. Unknown credit isn't blocked. */
export function checkNomacCredit(creditUsd: number | null): NomacCapDecision {
  if (creditUsd !== null && creditUsd < NO_BOXES_CREDIT_USD) return { ok: false, reason: `NoMac has only $${creditUsd.toFixed(2)} of credit left. No new box gets NoMac until it is topped up.` };
  return { ok: true, warning: null };
}

/**
 * The one low-budget "Needs you" card's text, or null while all is well: the credit is under `LOW_CREDIT_USD`, or today's
 * spend is at 80% of the cap (`checkNomacCap`'s warning level). Both reasons share one card (the same id), and the summary
 * starts with a fixed phrase so a dismissed card stays dismissed while the numbers move.
 */
export function nomacLowCard(creditUsd: number | null, spentToday: number | null, capUsd: number | null): { title: string; headline: string; summary: string; severity: number } | null {
  const lowCredit = creditUsd !== null && creditUsd < LOW_CREDIT_USD;
  const nearCap = capUsd !== null && spentToday !== null && spentToday >= capUsd * 0.8;
  if (!lowCredit && !nearCap) return null;
  const lines: string[] = [];
  if (lowCredit) lines.push(`Credit left: $${creditUsd.toFixed(2)}.${creditUsd < NO_BOXES_CREDIT_USD ? ' Boxes no longer get NoMac.' : ` Under $${NO_BOXES_CREDIT_USD.toFixed(2)}, boxes stop getting NoMac.`}`);
  if (nearCap) lines.push(`Spent today: about $${spentToday.toFixed(2)} of the $${capUsd.toFixed(2)} daily cap${spentToday >= capUsd ? ' (reached: no new box gets NoMac until tomorrow, UTC)' : ''}.`);
  return {
    title: lowCredit ? 'NoMac credit is running low' : 'NoMac is near its daily cap',
    headline: lowCredit ? 'Top up NoMac, or Swift work stops.' : 'Swift work will stop at the daily cap; raise it on the Machines page if needed.',
    summary: `NoMac budget.\n${lines.join('\n')}`,
    // How bad: a dismissal holds while this doesn't rise (credit under $1 and the cap reached count as worse; drifting numbers don't).
    severity: (lowCredit ? (creditUsd < NO_BOXES_CREDIT_USD ? 2 : 1) : 0) + (nearCap ? (spentToday >= capUsd ? 2 : 1) : 0),
  };
}

export interface NomacSpendDeps {
  capUsd: () => number | null;
  today: (creditUsd: number | null) => Promise<number | null>;
}

export const liveNomacSpend: NomacSpendDeps = { capUsd: () => readNomacCap(), today: (c) => nomacSpentToday(c) };

/** Read the credit from `nomac whoami`, null when it can't be read. Never throws. */
export async function readNomacCredit(runner: NomacRunner = realNomac): Promise<number | null> {
  try {
    const r = await runner(['whoami']);
    return r.code === 0 ? parseCredit(r.stdout) : null;
  } catch {
    return null;
  }
}

/** Whether Shephrd may hand NoMac to one more box: false when today's credit use is at the cap. Never throws. */
export async function nomacWithinCap(runner: NomacRunner = realNomac, spend: NomacSpendDeps = liveNomacSpend, now: number = Date.now()): Promise<NomacCapDecision> {
  const credit = await readNomacCredit(runner);
  const low = checkNomacCredit(credit);
  if (!low.ok) return low;
  const cap = spend.capUsd();
  if (cap == null) return { ok: true, warning: null };
  const spent = await spend.today(credit).catch(() => null);
  return checkNomacCap(cap, spent, now);
}

const BUDGET_TTL_MS = 2 * 60_000;
type LowCard = NonNullable<ReturnType<typeof nomacLowCard>>;
let budget: { at: number; v: (LowCard & { at: number }) | null } | null = null;
/** When the low-budget condition began; kept while it lasts so the card's age doesn't reset on each refresh. */
let lowSince: number | null = null;

/** Test hook: forget the cached budget reading. */
export const resetNomacBudget = () => void ((budget = null), (lowSince = null));

/**
 * The low-budget card's text now (null: all well, or NoMac isn't signed in / readable), cached for 2 minutes because the
 * attention list is rebuilt often and each reading runs `nomac whoami`. Never throws.
 */
export async function nomacLowNow(runner: NomacRunner = realNomac, spend: NomacSpendDeps = liveNomacSpend, signedIn = nomacSignedIn(), now = Date.now()): Promise<(LowCard & { at: number }) | null> {
  if (!signedIn) return null;
  if (budget && now - budget.at < BUDGET_TTL_MS) return budget.v;
  const credit = await readNomacCredit(runner);
  const spent = await spend.today(credit).catch(() => null);
  const card = nomacLowCard(credit, spent, spend.capUsd());
  lowSince = card ? (lowSince ?? now) : null;
  const v = card && { ...card, at: lowSince! };
  budget = { at: now, v };
  return v;
}

/** The NoMac machine, or null when the CLI isn't installed here. Never throws. */
export async function nomacMachine(run: NomacRunner, spend?: NomacSpendDeps): Promise<Machine | null> {
  const base = { id: 'nomac', kind: 'nomac' as const, name: 'NoMac', sessions: [], actions: [] as Machine['actions'] };
  let who: NomacResult;
  try {
    who = await run(['whoami']);
  } catch (err) {
    if (isMissing(err)) return null;
    return { ...base, status: 'unreachable', detail: "Couldn't run the nomac CLI", nomac: { running: false } };
  }
  if (who.code !== 0) return { ...base, status: 'needs-repair', detail: 'Not signed in: run nomac login on the server', nomac: { running: false } };
  const credit = parseCredit(who.stdout);
  const capUsd = spend?.capUsd() ?? null;
  const spentTodayUsd = spend ? await spend.today(credit).catch(() => null) : null;
  const creditLine = credit == null ? '' : ` · $${credit.toFixed(2)} credit left`;
  const capLine = capUsd == null ? '' : spentTodayUsd == null ? ` · cap $${capUsd.toFixed(2)}/day` : ` · ~$${spentTodayUsd.toFixed(2)} of $${capUsd.toFixed(2)}/day used (estimated)`;
  const nomac = { running: false, ...(credit == null ? {} : { creditUsd: credit }), ...(capUsd == null ? {} : { capUsd }), ...(spentTodayUsd == null ? {} : { spentTodayUsd }) };
  let st: ReturnType<typeof parseStatus> = null;
  try {
    const r = await run(['status', '--json']);
    st = r.code === 0 ? parseStatus(r.stdout) : null;
  } catch {}
  if (!st) return { ...base, status: 'unreachable', detail: `Couldn't read whether a Mac is running${creditLine}${capLine}`, nomac };
  const what = !st.running ? 'No Mac running' : st.elsewhere ? 'A Mac is running (started from another folder)' : 'A Mac is running';
  // `nomac stop` stops the Mac this server's folder started; a Mac another folder started is not ours to stop.
  const actions: Machine['actions'] = st.running && !st.elsewhere ? ['stop'] : [];
  return { ...base, actions, status: 'ok', detail: `${what}${creditLine}${capLine}`, nomac: { ...nomac, running: st.running, ...(st.elsewhere ? { elsewhere: true } : {}) } };
}

export type NomacStopOutcome = { stopped: true; wasRunning: boolean } | { stopped: false; reason: string };

/** `POST /api/machines/nomac/stop`: `nomac stop` for the Mac this server started. Refuses a Mac another folder started. */
export async function stopNomac(run: NomacRunner = realNomac): Promise<NomacStopOutcome> {
  let st: ReturnType<typeof parseStatus> = null;
  try {
    const r = await run(['status', '--json']);
    st = r.code === 0 ? parseStatus(r.stdout) : null;
  } catch (err) {
    return { stopped: false, reason: isMissing(err) ? 'The nomac CLI is not installed on this server.' : "Couldn't run the nomac CLI." };
  }
  if (!st) return { stopped: false, reason: "Couldn't read whether a Mac is running." };
  if (!st.running) return { stopped: true, wasRunning: false };
  if (st.elsewhere) return { stopped: false, reason: "That Mac was started from another folder, so Shephrd won't stop it. Stop it from there." };
  try {
    const r = await run(['stop']);
    return r.code === 0 ? { stopped: true, wasRunning: true } : { stopped: false, reason: redact(`nomac stop failed (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 200)}`) };
  } catch {
    return { stopped: false, reason: "Couldn't run the nomac CLI." };
  }
}
