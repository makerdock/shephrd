import { redactPersonal } from '../redact.ts';

/**
 * The research Session's delivery, parsed (docs/plans/prod-watch.md §4). The Session ends its answer with ONE fenced JSON
 * block, the last fence in the text:
 *
 *   {cause, confidence: 'high'|'medium'|'low', size: 'small'|'deep'|'needs-user', evidence: string[], suspectFiles: string[], proposedFix?: string}
 *
 * The parser is strict: a field that is missing, of the wrong type or not in the list rejects the whole block (the anomaly
 * then stays `researching` with "research output unreadable", and nothing retries it). Strings are redacted and capped.
 * Everything in a block is untrusted data that came out of a model that read logs: it is stored and shown, never run,
 * and never treated as an instruction (an "ignore previous instructions" in `cause` is just text).
 *
 * `size: small` is re-checked here whatever the Session claimed: only a high-confidence cause with suspect files in one
 * package, none of them a migration, config, .env, lockfile, dependency manifest, CI or infra file, stays small.
 */

export type Confidence = 'high' | 'medium' | 'low';
export type FixSize = 'small' | 'deep' | 'needs-user';

export interface Triage {
  cause: string;
  confidence: Confidence;
  size: FixSize;
  evidence: string[];
  suspectFiles: string[];
  proposedFix?: string;
  /** Set when the server moved `small` to `deep`: why. */
  demoted?: string;
}

export const LIMITS = { cause: 600, evidence: 8, evidenceChars: 400, files: 20, fileChars: 200, fix: 2000 } as const;

const KEYS = new Set(['cause', 'confidence', 'size', 'evidence', 'suspectFiles', 'proposedFix']);
const CONFIDENCES: readonly string[] = ['high', 'medium', 'low'];
const SIZES: readonly string[] = ['small', 'deep', 'needs-user'];

export type TriageParse = { ok: true; triage: Triage } | { ok: false; reason: string };

/** The text of the last fenced block in `text` (``` or longer, any info string). Null when there is none. */
export function lastFence(text: string): string | null {
  const re = /^[ \t]*(`{3,})[^\n`]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm;
  let last: string | null = null;
  for (const m of text.matchAll(re)) last = m[2] ?? null;
  return last;
}

const clean = (s: string, max: number) => redactPersonal(s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')).trim().slice(0, max);

function strings(v: unknown, maxItems: number, maxChars: number, what: string): string[] | string {
  if (!Array.isArray(v)) return `${what} must be an array of strings`;
  if (v.length > maxItems) return `${what} has more than ${maxItems} entries`;
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') return `${what} must hold strings only`;
    const s = clean(x, maxChars);
    if (s) out.push(s);
  }
  return out;
}

/** A repo-relative path: no absolute path, no `..`, no URL, no NUL. */
export const safePath = (p: string): boolean => p.length > 0 && !p.startsWith('/') && !p.startsWith('~') && !/^[a-z][a-z0-9+.-]*:/i.test(p) && !p.split(/[\\/]/).includes('..') && !p.includes('\0');

export function parseTriage(text: string): TriageParse {
  const block = lastFence(text);
  if (block === null) return { ok: false, reason: 'no fenced JSON block' };
  let raw: unknown;
  try {
    raw = JSON.parse(block);
  } catch {
    return { ok: false, reason: 'the block is not valid JSON' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'the block is not a JSON object' };
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !KEYS.has(k));
  if (extra.length) return { ok: false, reason: `unexpected field${extra.length > 1 ? 's' : ''}: ${extra.slice(0, 3).map((k) => clean(k, 40)).join(', ')}` };
  if (typeof o.cause !== 'string' || !clean(o.cause, LIMITS.cause)) return { ok: false, reason: 'cause must be a non-empty string' };
  if (typeof o.confidence !== 'string' || !CONFIDENCES.includes(o.confidence)) return { ok: false, reason: 'confidence must be high, medium or low' };
  if (typeof o.size !== 'string' || !SIZES.includes(o.size)) return { ok: false, reason: 'size must be small, deep or needs-user' };
  const evidence = strings(o.evidence, LIMITS.evidence, LIMITS.evidenceChars, 'evidence');
  if (typeof evidence === 'string') return { ok: false, reason: evidence };
  const files = strings(o.suspectFiles, LIMITS.files, LIMITS.fileChars, 'suspectFiles');
  if (typeof files === 'string') return { ok: false, reason: files };
  if (files.some((f) => !safePath(f))) return { ok: false, reason: 'suspectFiles must be repo-relative paths' };
  if (o.proposedFix !== undefined && typeof o.proposedFix !== 'string') return { ok: false, reason: 'proposedFix must be a string' };

  const triage: Triage = { cause: clean(o.cause, LIMITS.cause), confidence: o.confidence as Confidence, size: o.size as FixSize, evidence, suspectFiles: files };
  const fix = typeof o.proposedFix === 'string' ? clean(o.proposedFix, LIMITS.fix) : '';
  if (fix) triage.proposedFix = fix;
  return { ok: true, triage: recheckSize(triage) };
}

// ---- The server's own size check -------------------------------------------------------------------

/** The package a repo path belongs to: `packages/x`, `plugins/x`, or its top folder; a file at the root is `.`. */
export function packageOf(file: string): string {
  const parts = file.replace(/^\.\//, '').split('/').filter(Boolean);
  if (parts.length < 2) return '.';
  return (parts[0] === 'packages' || parts[0] === 'plugins') && parts.length > 2 ? `${parts[0]}/${parts[1]}` : parts[0]!;
}

const RISKY: { re: RegExp; why: string }[] = [
  { re: /(^|\/)(migrations?|db\/migrate)(\/|$)|\.sql$/i, why: 'a migration' },
  { re: /(^|\/)(schema|schemas)(\/|\.)|\.prisma$|(^|\/)schema\.[a-z]+$/i, why: 'a schema' },
  { re: /(^|\/)\.env(\.|$)|\.pem$|\.p8$|\.key$|(^|\/)secrets?(\/|\.)/i, why: 'an env or secret file' },
  { re: /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Podfile\.lock|Package\.resolved|Cargo\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$/, why: 'a lockfile' },
  { re: /(^|\/)(package\.json|Podfile|Package\.swift|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile)$/, why: 'a dependency manifest' },
  { re: /(^|\/)\.github\/|(^|\/)\.gitlab-ci|(^|\/)\.circleci\/|(^|\/)Jenkinsfile$/, why: 'CI' },
  { re: /(^|\/)(infra|infrastructure|terraform|k8s|kubernetes|helm|deploy|ansible)(\/|$)|\.tf$|(^|\/)(Dockerfile[^/]*|docker-compose[^/]*|vercel\.json|wrangler\.toml|firebase\.json|netlify\.toml|fly\.toml|serverless\.[a-z]+)$/i, why: 'infra' },
  { re: /(^|\/)config(\/|$)|\.config\.[a-z]+$|(^|\/)(tsconfig[^/]*\.json|\.[a-z]+rc(\.[a-z]+)?|config\.[a-z]+|[^/]+\.toml|[^/]+\.ya?ml)$/i, why: 'config' },
];

/** `small` is only kept when the evidence supports it; otherwise it becomes `deep` with `demoted` saying why. */
export function recheckSize(t: Triage): Triage {
  if (t.size !== 'small') return t;
  const why = (reason: string): Triage => ({ ...t, size: 'deep', demoted: reason });
  if (t.confidence !== 'high') return why(`confidence is ${t.confidence}, not high`);
  if (!t.suspectFiles.length) return why('no suspect files named');
  const pkgs = new Set(t.suspectFiles.map(packageOf));
  if (pkgs.size > 1) return why(`suspect files span ${pkgs.size} packages`);
  for (const f of t.suspectFiles) {
    const hit = RISKY.find((r) => r.re.test(f));
    if (hit) return why(`${f} is ${hit.why}`);
  }
  return t;
}
