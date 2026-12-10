/**
 * What a host_cli call sends back: the CLI's output made safe and small. Defense in depth, since the allowlist
 * (`policy.ts`) already refuses every command that prints a secret value:
 *
 * - `clean`: ANSI escapes and control bytes out (the box reads this as text; a spinner is noise).
 * - `scrub`: `redact()` (token shapes, `KEY=value` assignments, `Authorization:` headers), then every secret-looking
 *   value in the server's own environment, literally, wherever it shows up (a CLI that echoes `VERCEL_TOKEN`).
 * - `keyNames`: `railway variables` is run with `--json` and only the names are returned, never a value.
 * - `capText`: head and tail kept, the middle cut with a note saying how much.
 */
import { redact } from '../redact.ts';

/** Total bytes of stdout + stderr sent back (docs/API.md "Host CLI"). */
export const OUTPUT_CAP_BYTES = 200 * 1024;
/** A reply the bridge accepts is at most 256 KB serialized (`cloud/calls.ts` `MAX_REPLY_BYTES`); stay under it with margin. */
export const REPLY_BUDGET_BYTES = 240 * 1024;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export function clean(s: string): string {
  return s.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '');
}

const SECRET_NAME = /(token|secret|password|passwd|api[_-]?key|_key$|credential|auth)/i;

/** The values in this process's environment that look like credentials: scrubbed literally from any output. */
export function secretValues(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(env)) if (v && v.length >= 8 && SECRET_NAME.test(k)) out.add(v);
  return [...out].sort((a, b) => b.length - a.length);
}

export function scrub(text: string, literals: string[]): string {
  let out = redact(text);
  for (const v of literals) if (out.includes(v)) out = out.split(v).join('[redacted]');
  return out;
}

/** `{"A": "x", "B": "y"}` → `A\nB`, or null when it isn't a JSON object (then nothing is returned, not the raw text). */
export function keyNames(json: string): string | null {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return Object.keys(v).sort().join('\n');
}

export interface Capped {
  text: string;
  truncated: boolean;
  /** Bytes dropped from the middle. */
  dropped: number;
}

/** At most `maxBytes` of UTF-8: the first 60 % and the last 40 %, `[… N bytes cut …]` between. */
export function capText(s: string, maxBytes: number): Capped {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false, dropped: 0 };
  const head = Math.floor(maxBytes * 0.6);
  const tail = maxBytes - head;
  const dropped = buf.length - head - tail;
  const a = buf.subarray(0, head).toString('utf8').replace(/�$/, '');
  const b = buf.subarray(buf.length - tail).toString('utf8').replace(/^�/, '');
  return { text: `${a}\n[… ${dropped} bytes cut …]\n${b}`, truncated: true, dropped };
}
