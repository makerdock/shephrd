import { randomUUID } from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import type { DataSource, DataSourceKind } from '@shephrd/shared';
import { getSourceByKind, upsertSource } from './store.ts';
import { DETECT_THRESHOLD, SIGNATURES, type SignalChannel } from './signatures.ts';

/**
 * Prod watch's repo detector (docs/plans/prod-watch.md §1, Security). Deterministic: no model, no network.
 *
 * `detectSources(repoRoot)` reads a few manifests and config files and scores each kind against `signatures.ts`.
 * `syncDetectedSources(workspaceId, repoRoot)` writes the result into `data_sources` as `detected`, never downgrading a
 * row that is already connected, declined or in error (it only refreshes the evidence).
 *
 * Secrets: `.env` and every `.env.*` except `.env.example` are NEVER read (`safeRead` refuses them, whatever asks), and
 * from `.env.example` only variable NAMES are kept. Files that can hold credentials (`.sentryclirc`, `google-services.json`,
 * `.vercel/`) are matched by their path alone, never opened. The walk is bounded in depth, entries and bytes, skips
 * `node_modules`, `.git`, `Pods` and build directories, and never follows symlinks.
 */

export const MAX_DEPTH = 6;
export const MAX_ENTRIES = 5000;
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_LOCKFILE_BYTES = 1024 * 1024;
const MAX_WORKFLOWS = 30;
const MAX_EVIDENCE_PER_KIND = 8;
const MAX_EVIDENCE_LEN = 120;

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'Pods', 'build', 'dist', 'out', '.build', 'DerivedData', 'Carthage', '.next', '.nuxt', '.turbo',
  'target', 'vendor', '.venv', 'venv', '__pycache__', '.gradle', 'coverage', 'xcuserdata', '.swiftpm', '.cache',
]);
/** Hidden directories worth walking into (everything else starting with `.` is skipped). */
const HIDDEN_DIRS = new Set(['.github', '.vercel']);

/** The file system the detector uses, injectable so a test can spy on every read. */
export interface DetectFs {
  readdir(dir: string): { name: string; isDirectory: boolean; isFile: boolean }[];
  /** At most `maxBytes` of the file as text; null when unreadable. */
  readFile(file: string, maxBytes: number): string | null;
  /** Modification time in ms; null when missing. */
  mtimeMs(file: string): number | null;
}

export const realFs: DetectFs = {
  readdir(dir) {
    return nodeFs.readdirSync(dir, { withFileTypes: true }).map((e) => ({
      name: e.name,
      // Symlinks are neither: they are never followed.
      isDirectory: e.isDirectory(),
      isFile: e.isFile(),
    }));
  },
  readFile(file, maxBytes) {
    let fd: number | null = null;
    try {
      fd = nodeFs.openSync(file, 'r');
      const buf = Buffer.alloc(maxBytes);
      const n = nodeFs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, n).toString('utf8');
    } catch {
      return null;
    } finally {
      if (fd !== null) nodeFs.closeSync(fd);
    }
  },
  mtimeMs(file) {
    try {
      return nodeFs.statSync(file).mtimeMs;
    } catch {
      return null;
    }
  },
};

export interface DetectedSource {
  kind: DataSourceKind;
  /** Sum of the matched signals' weights; at least `DETECT_THRESHOLD`. */
  score: number;
  /** Why, e.g. "package.json: @sentry/nextjs". Names and paths only, never values. */
  evidence: string[];
}

export interface DetectOptions {
  fs?: DetectFs;
  /** Force (true) or suppress (false) the `shephrd-journal` kind. Default: the repo has packages/shared and server/src/prodwatch. */
  shephrdRepo?: boolean;
}

/** `.env` and `.env.<anything>` other than `.env.example`: never read. */
export function isForbiddenEnvFile(file: string): boolean {
  const base = path.basename(file);
  return (base === '.env' || base.startsWith('.env.')) && base !== '.env.example';
}

interface Walked {
  /** Repo-relative paths with `/` separators; directories end in `/`. */
  paths: string[];
}

function walk(root: string, fs: DetectFs): Walked {
  const paths: string[] = [];
  const visit = (rel: string, depth: number) => {
    if (paths.length >= MAX_ENTRIES) return;
    let entries: ReturnType<DetectFs['readdir']>;
    try {
      entries = fs.readdir(rel ? path.join(root, rel) : root);
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (paths.length >= MAX_ENTRIES) return;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (e.name.startsWith('.') && !HIDDEN_DIRS.has(e.name)) continue;
        paths.push(`${p}/`);
        if (depth < MAX_DEPTH) visit(p, depth + 1);
      } else if (e.isFile) {
        paths.push(p);
      }
    }
  };
  visit('', 1);
  return { paths };
}

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const LOCKFILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock']);
const APPLE_FILES = new Set(['Podfile', 'Podfile.lock', 'Package.resolved', 'Package.swift', 'project.pbxproj']);
const PY_FILES = /^(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/;

/** Files whose change should trigger a rescan. */
export function isManifestPath(p: string): boolean {
  const b = base(p);
  return (
    b === 'package.json' || LOCKFILES.has(b) || APPLE_FILES.has(b) || PY_FILES.test(b) || b === '.env.example' ||
    b === 'vercel.json' || b === 'wrangler.toml' || b === 'firebase.json' || b === 'Fastfile' || b === 'GoogleService-Info.plist' ||
    b === 'google-services.json' || b === '.sentryclirc' || /^sentry\.[\w.-]+\.config\.\w+$/.test(b) ||
    p.endsWith('supabase/config.toml') || /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(p)
  );
}

/** Variable names from `.env.example` text. Values (everything after `=`) are dropped here, never kept. */
export function envNames(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) out.add(m[1]!);
  }
  return [...out];
}

/** Dependency names of one package.json (dependencies, devDependencies, peer, optional). */
function npmNames(text: string): string[] {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const out = new Set<string>();
    for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const d = j[k];
      if (d && typeof d === 'object') for (const n of Object.keys(d)) out.add(n);
    }
    return [...out];
  } catch {
    return [];
  }
}

interface ListItem {
  from: string;
  value: string;
}
interface TextItem {
  from: string;
  text: string;
}

const clip = (s: string) => (s.length > MAX_EVIDENCE_LEN ? `${s.slice(0, MAX_EVIDENCE_LEN - 1)}…` : s);

function looksShephrd(paths: Set<string>): boolean {
  return paths.has('packages/shared/') && paths.has('server/src/prodwatch/');
}

export function detectSources(repoRoot: string, opts: DetectOptions = {}): DetectedSource[] {
  const fs = opts.fs ?? realFs;
  const { paths } = walk(repoRoot, fs);
  const pathSet = new Set(paths);

  /** Reads one file, but never a `.env` that is not `.env.example`. */
  const safeRead = (rel: string, maxBytes: number): string | null => {
    if (isForbiddenEnvFile(rel)) return null;
    return fs.readFile(path.join(repoRoot, rel), maxBytes);
  };

  const lists: Record<'npm' | 'env' | 'file', ListItem[]> = { npm: [], env: [], file: [] };
  const texts: Record<'npm-lock' | 'py' | 'apple' | 'workflow' | 'fastfile', TextItem[]> = {
    'npm-lock': [], py: [], apple: [], workflow: [], fastfile: [],
  };

  let workflows = 0;
  for (const p of paths) {
    lists.file.push({ from: 'file', value: p });
    if (p.endsWith('/')) continue;
    const b = base(p);
    if (b === 'package.json') {
      const t = safeRead(p, MAX_FILE_BYTES);
      if (t !== null) for (const n of npmNames(t)) lists.npm.push({ from: p, value: n });
    } else if (LOCKFILES.has(b)) {
      const t = safeRead(p, MAX_LOCKFILE_BYTES);
      if (t !== null) texts['npm-lock'].push({ from: p, text: t });
    } else if (APPLE_FILES.has(b)) {
      const t = safeRead(p, b === 'project.pbxproj' ? MAX_LOCKFILE_BYTES : MAX_FILE_BYTES);
      if (t !== null) texts.apple.push({ from: p, text: t });
    } else if (PY_FILES.test(b)) {
      const t = safeRead(p, MAX_FILE_BYTES);
      if (t !== null) texts.py.push({ from: p, text: t });
    } else if (b === '.env.example') {
      const t = safeRead(p, MAX_FILE_BYTES);
      if (t !== null) for (const n of envNames(t)) lists.env.push({ from: p, value: n });
    } else if (b === 'Fastfile') {
      const t = safeRead(p, MAX_FILE_BYTES);
      if (t !== null) texts.fastfile.push({ from: p, text: t });
    } else if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) && workflows < MAX_WORKFLOWS) {
      workflows++;
      const t = safeRead(p, MAX_FILE_BYTES);
      if (t !== null) texts.workflow.push({ from: p, text: t });
    }
  }

  const shephrd = opts.shephrdRepo ?? looksShephrd(pathSet);
  const out: DetectedSource[] = [];
  for (const kind of Object.keys(SIGNATURES) as DataSourceKind[]) {
    let score = 0;
    const evidence: { weight: number; text: string }[] = [];
    for (const s of SIGNATURES[kind].signals) {
      const hits: string[] = [];
      const ch: SignalChannel = s.channel;
      if (ch === 'repo') {
        if (shephrd && s.match.test('shephrd')) hits.push('repo: packages/shared + server/src/prodwatch (the Shephrd repo)');
      } else if (ch === 'npm' || ch === 'env' || ch === 'file') {
        for (const it of lists[ch]) {
          if (!s.match.test(it.value)) continue;
          hits.push(ch === 'file' ? `file: ${it.value}` : `${it.from}: ${it.value}`);
          if (hits.length >= 3) break;
        }
      } else {
        for (const it of texts[ch]) {
          const m = s.match.exec(it.text);
          if (!m) continue;
          hits.push(`${it.from}: ${(m[1] ?? m[0]).trim()}`);
          if (hits.length >= 3) break;
        }
      }
      if (hits.length === 0) continue;
      score += s.weight;
      for (const h of hits) evidence.push({ weight: s.weight, text: clip(h) });
    }
    if (score < DETECT_THRESHOLD) continue;
    evidence.sort((a, b) => b.weight - a.weight);
    const unique = [...new Set(evidence.map((e) => e.text))].slice(0, MAX_EVIDENCE_PER_KIND);
    out.push({ kind, score, evidence: unique });
  }
  return out;
}

export interface SyncResult {
  detected: DetectedSource[];
  /** Rows created or whose evidence changed. */
  written: number;
}

/**
 * Writes what the detector found into `data_sources`. A new kind becomes a `detected` row; an existing row (any status:
 * connected, declined, error, detected) keeps everything but its evidence. Kinds no longer found are left alone.
 */
export function syncDetectedSources(workspaceId: string, repoRoot: string, opts: DetectOptions & { now?: number } = {}): SyncResult {
  const detected = detectSources(repoRoot, opts);
  const now = opts.now ?? Date.now();
  let written = 0;
  for (const d of detected) {
    const existing = getSourceByKind(workspaceId, d.kind);
    if (existing) {
      if (JSON.stringify(existing.evidence) === JSON.stringify(d.evidence)) continue;
      upsertSource({ ...existing, evidence: d.evidence });
    } else {
      const row: DataSource = {
        id: `ds_${randomUUID()}`,
        workspaceId,
        kind: d.kind,
        status: 'detected',
        evidence: d.evidence,
        connection: null,
        cadenceMs: SIGNATURES[d.kind].cadenceMs,
        lastScanAt: null,
        cursor: null,
        baseline: null,
        error: null,
        createdAt: now,
      };
      upsertSource(row);
    }
    written++;
  }
  return { detected, written };
}

// ---- Triggers ---------------------------------------------------------------------------

/** Why a rescan is being considered: a Workspace was added, a PR merged, the daily tick, or a poll for manifest changes. */
export type DetectTrigger = 'workspace-added' | 'merge' | 'daily' | 'poll';

export const DAILY_MS = 24 * 60 * 60 * 1000;

/** path → mtime (ms) of every manifest the detector reads. Cheap: one bounded walk and a stat per manifest. */
export type ManifestSnapshot = Record<string, number>;

export function manifestSnapshot(repoRoot: string, fs: DetectFs = realFs): ManifestSnapshot {
  const snap: ManifestSnapshot = {};
  for (const p of walk(repoRoot, fs).paths) {
    if (p.endsWith('/') || !isManifestPath(p)) continue;
    const m = fs.mtimeMs(path.join(repoRoot, p));
    if (m !== null) snap[p] = m;
  }
  return snap;
}

export function manifestsChanged(prev: ManifestSnapshot | null, next: ManifestSnapshot): boolean {
  if (!prev) return true;
  const a = Object.keys(prev);
  const b = Object.keys(next);
  if (a.length !== b.length) return true;
  return b.some((k) => prev[k] !== next[k]);
}

export interface RescanInput {
  trigger: DetectTrigger;
  now: number;
  /** When this Workspace was last scanned; null if never. */
  lastScanAt: number | null;
  prev: ManifestSnapshot | null;
  next: ManifestSnapshot;
  dailyMs?: number;
}

/** The decision, pure: should the detector run again? Added Workspaces and merges always; otherwise when a manifest changed or a day passed. */
export function shouldRescan(i: RescanInput): { rescan: boolean; why: string } {
  if (i.trigger === 'workspace-added') return { rescan: true, why: 'workspace added' };
  if (i.trigger === 'merge') return { rescan: true, why: 'merge' };
  if (i.lastScanAt === null) return { rescan: true, why: 'never scanned' };
  if (manifestsChanged(i.prev, i.next)) return { rescan: true, why: 'manifest changed' };
  if (i.trigger === 'daily' && i.now - i.lastScanAt >= (i.dailyMs ?? DAILY_MS)) return { rescan: true, why: 'daily' };
  return { rescan: false, why: 'unchanged' };
}

const lastScan = new Map<string, { at: number; snapshot: ManifestSnapshot }>();

/**
 * The hook the server calls on Workspace added / daily / manifest poll / merge. Takes the manifest snapshot, decides with
 * `shouldRescan`, and syncs when it says so. Not wired into startup here (a later ticket does that).
 */
export function rescanIfNeeded(
  workspaceId: string,
  repoRoot: string,
  trigger: DetectTrigger,
  opts: DetectOptions & { now?: number } = {},
): { rescanned: boolean; why: string; result: SyncResult | null } {
  const now = opts.now ?? Date.now();
  const snapshot = manifestSnapshot(repoRoot, opts.fs);
  const prior = lastScan.get(workspaceId) ?? null;
  const d = shouldRescan({ trigger, now, lastScanAt: prior?.at ?? null, prev: prior?.snapshot ?? null, next: snapshot });
  if (!d.rescan) return { rescanned: false, why: d.why, result: null };
  const result = syncDetectedSources(workspaceId, repoRoot, opts);
  lastScan.set(workspaceId, { at: now, snapshot });
  return { rescanned: true, why: d.why, result };
}

/** Test hook: forget what `rescanIfNeeded` remembers. */
export function resetRescanState() {
  lastScan.clear();
}
