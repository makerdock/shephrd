import { execFile } from 'node:child_process';
import type { Machine } from '@shephrd/shared';

/**
 * The NoMac row of the Machines page: `nomac status --json` (is a Mac running) and `nomac whoami` (credit left). Only
 * those two read-only commands are ever run, through an injectable runner. `whoami` also prints the API key's id: only
 * its `Mac credit:` line is parsed, and nothing it prints is passed on or logged.
 */

export interface NomacResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs `nomac <args>`; rejects with `code: 'ENOENT'` when the CLI isn't installed. */
export type NomacRunner = (args: string[]) => Promise<NomacResult>;

const TIMEOUT_MS = 8000;

export const realNomac: NomacRunner = (args) =>
  new Promise((resolve, reject) => {
    execFile('nomac', args, { timeout: TIMEOUT_MS, env: { ...process.env, PATH: `${process.env.PATH ?? ''}:${process.env.HOME ?? ''}/.local/bin:/opt/homebrew/bin:/usr/local/bin` } }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') return reject(err);
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });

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

/** The NoMac machine, or null when the CLI isn't installed here. Never throws. */
export async function nomacMachine(run: NomacRunner): Promise<Machine | null> {
  const base = { id: 'nomac', kind: 'nomac' as const, name: 'NoMac', sessions: [], actions: [] };
  let who: NomacResult;
  try {
    who = await run(['whoami']);
  } catch (err) {
    if (isMissing(err)) return null;
    return { ...base, status: 'unreachable', detail: "Couldn't run the nomac CLI", nomac: { running: false } };
  }
  if (who.code !== 0) return { ...base, status: 'needs-repair', detail: 'Not signed in: run nomac login on the server', nomac: { running: false } };
  const credit = parseCredit(who.stdout);
  const creditLine = credit == null ? '' : ` · $${credit.toFixed(2)} credit left`;
  const nomac = { running: false, ...(credit == null ? {} : { creditUsd: credit }) };
  let st: ReturnType<typeof parseStatus> = null;
  try {
    const r = await run(['status', '--json']);
    st = r.code === 0 ? parseStatus(r.stdout) : null;
  } catch {}
  if (!st) return { ...base, status: 'unreachable', detail: `Couldn't read whether a Mac is running${creditLine}`, nomac };
  const what = !st.running ? 'No Mac running' : st.elsewhere ? 'A Mac is running (started from another folder)' : 'A Mac is running';
  return { ...base, status: 'ok', detail: `${what}${creditLine}`, nomac: { ...nomac, running: st.running } };
}
