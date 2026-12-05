import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { PaAgent, WorkspaceLogo, WorkspaceLogoKind } from '@shephrd/shared';
import { config } from '../config.ts';
import { db, parseJson } from '../store/db.ts';
import { SEARCH_PATH, execPrompt, which } from '../pa/acpx.ts';
import { backgroundHarness } from '../pa/settings.ts';
import { LOGO_TYPES, MAX_LOGO_BYTES, discoverLogos, icnsPng, insideRoot, repoTop } from './logo-discovery.ts';
import { type LogoGround, logoGround, trimMargin } from './logo-ground.ts';
import { remoteRepo } from './profile.ts';

/**
 * Workspace logos: when the server first sees a Workspace (and once, as a backfill, for every Workspace that has none),
 * a headless Claude Code run reads that Workspace's repo, read-only, and names the files that are its existing logo.
 * The server ranks those together with its own scan of the usual places (`logo-discovery.ts`), copies the best into
 * `<dataDir>/logos/<workspaceId>.<ext>` with a 256 px PNG beside it, and records the result in SQLite
 * (`workspace_logos`). Nothing is generated: with no logo in the repo and no GitHub organisation avatar the status is
 * `none`, and clients draw a monogram. The target repo is never written to.
 *
 * Idempotent: a Workspace with a logo, or with an attempt in the last `RETRY_MS`, is never run again, except by
 * `refetch` (the app's "Refetch logo"), when its root changes, or (once) when it is a GitHub avatar from a search older
 * than `SCAN_VERSION`. One run at a time, never on the snapshot path.
 *
 * Scoping: a run for Workspace A is started in A's root and every path it names is checked to be inside that root
 * (real paths, symlinks resolved) before anything is read; the scan never follows a symlinked folder. When A's root is
 * a folder inside a git repo (`<repo>/server`) and has no logo of its own, the repo's top folder is searched the same way.
 */

/** A `none` or `failed` attempt is retried by the trigger at most this often. */
export const RETRY_MS = 24 * 60 * 60_000;
const TIMEOUT_SECONDS = 150;
const NORMALIZED_PX = 256;
/**
 * Off macOS, without ImageMagick, a PNG or JPEG this small is served as found instead of a 256 px PNG; anything else
 * (SVG, ICNS, ICO, WebP, or a bigger file) gets no logo, and clients draw a monogram.
 */
export const ORIGINAL_FALLBACK_BYTES = 1024 * 1024;
/** The cheapest model that explores well; Codex and Devin run on their default. */
const MODEL: Record<PaAgent, string | null> = { claude: 'haiku', codex: null, devin: null };

const SYSTEM_PROMPT =
  "You find a code repository's existing logo for a dashboard. You only read files inside your working directory, you never create or edit anything, and you finish with one JSON object: no prose, no code fence.";

export function instructions(github: string | null): string {
  return [
    "The repository is your current working directory. Find the image files that ARE this project's logo or app icon. Do not invent or draw one.",
    'Stay inside the working directory: never read a path outside it. Skip node_modules, vendor, dist, build, Pods, .next and other generated folders, and test fixtures.',
    'Look, in this order:',
    '1. App icon assets: *.appiconset (the largest PNG), *.icns, Android res/mipmap-*/ic_launcher*.png, Expo/React Native assets/icon.png.',
    '2. public/, static/, app/ or assets/: a logo file, then favicon, apple-touch-icon, icon.svg; og-image last.',
    '3. Images the README shows that are the logo (not screenshots, badges or diagrams).',
    '4. Icons declared in package.json, app.json, a web manifest (manifest.json, site.webmanifest) or tauri.conf.json.',
    github ? `(Its GitHub repo is ${github}; the server checks the organisation avatar itself, so do not.)` : '',
    'Prefer SVG; otherwise the largest square PNG.',
    'Reply with JSON only, best first, at most 8 repo-relative paths (an empty list when there is no logo):',
    '{"candidates": string[]}',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The agent's candidate paths, or undefined when the reply isn't the JSON asked for. */
export function readCandidates(reply: string): string[] | undefined {
  const start = reply.lastIndexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const raw = JSON.parse(reply.slice(start, end + 1)) as { candidates?: unknown };
    if (!Array.isArray(raw.candidates)) return undefined;
    return raw.candidates.filter((c): c is string => typeof c === 'string' && !!c.trim()).slice(0, 8).map((c) => c.trim());
  } catch {
    return undefined;
  }
}

/** What is kept per Workspace (`workspace_logos.json`). File names are inside the logos directory. */
export interface LogoRecord {
  root: string;
  status: WorkspaceLogo['status'];
  kind: WorkspaceLogoKind | null;
  source: string | null;
  /** The original file, `<id>.<ext>`. */
  file: string | null;
  /** The 256 px PNG, `<id>-256.png`, when one could be made. */
  png: string | null;
  /** The ground it needs (`logo-ground.ts`); absent on records from before it was measured. */
  ground?: LogoGround;
  foundAt: number | null;
  attemptedAt: number | null;
  error: string | null;
  /** `SCAN_VERSION` of the run that wrote it; absent on records from before the repo-top search. */
  scan?: number;
}

/**
 * Bumped when the search finds more than it used to. A GitHub-avatar logo from an older run is fetched once more, since
 * the repo may hold a real one the old search missed (2: a Workspace rooted in `<repo>/server` searches the repo's top).
 */
export const SCAN_VERSION = 2;

db.exec(`CREATE TABLE IF NOT EXISTS workspace_logos (
  workspace_id TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  status TEXT NOT NULL,
  json TEXT NOT NULL
)`);

export function readRecord(workspaceId: string): LogoRecord | null {
  const row = db.prepare('SELECT json FROM workspace_logos WHERE workspace_id = ?').get(workspaceId) as { json: string } | undefined;
  return row ? parseJson<LogoRecord>(row.json) : null;
}

function writeRecord(workspaceId: string, rec: LogoRecord) {
  db.prepare('INSERT INTO workspace_logos (workspace_id, root, status, json) VALUES (?, ?, ?, ?) ON CONFLICT(workspace_id) DO UPDATE SET root = excluded.root, status = excluded.status, json = excluded.json').run(
    workspaceId,
    rec.root,
    rec.status,
    JSON.stringify(rec),
  );
}

/**
 * Whether the trigger should run for a Workspace: never seen, its root changed, its logo file is gone, or its last
 * `none`/`failed`/interrupted attempt is older than `RETRY_MS`. A found logo is never fetched again by the trigger.
 */
export function shouldFetch(rec: LogoRecord | null, root: string, now: number, fileExists: (name: string) => boolean): boolean {
  if (!rec || rec.root !== root) return true;
  if (rec.status === 'found') return !(rec.file && fileExists(rec.file)) || (rec.kind === 'github' && (rec.scan ?? 1) < SCAN_VERSION);
  return now - (rec.attemptedAt ?? 0) > RETRY_MS;
}

/** Workspace ids name files, so only herdr-shaped ids are used. */
const safeId = (id: string) => /^[\w.-]+$/.test(id) && !id.startsWith('.');

export interface LogoDeps {
  /** The headless run: candidate paths the agent found in `root` (repo-relative or absolute). */
  agent(root: string, github: string | null): Promise<string[]>;
  /** `owner/repo` of the root's GitHub remote, or null. */
  github(root: string): Promise<string | null>;
  /** The organisation avatar of `owner/repo`, or null (a person's avatar is not a project logo). */
  avatar(github: string): Promise<{ bytes: Buffer; ext: string } | null>;
  /** Write a PNG of at most 256 px a side from `src` to `dest`; false when it can't. */
  normalize(src: string, dest: string): Promise<boolean>;
  /** The repository `root` is in (its top folder), or null; searched when `root` itself has no logo. */
  repoTop(root: string): string | null;
  now(): number;
  /** `process.platform`: off macOS only a small PNG/JPEG is kept when it can't be normalised (`keepOriginal`). */
  platform: NodeJS.Platform;
}

/**
 * Whether a logo that couldn't be made into a 256 px PNG is still kept, served as found. On macOS (`sips`) any raster
 * is; an SVG or ICNS never is, since clients can't draw those reliably. Elsewhere (a Linux box without ImageMagick) only
 * a PNG or JPEG of at most `ORIGINAL_FALLBACK_BYTES`.
 */
export function keepOriginal(ext: string, bytes: number, platform: NodeJS.Platform): boolean {
  if (ext === '.svg' || ext === '.icns') return false;
  if (platform === 'darwin') return true;
  return ['.png', '.jpg', '.jpeg'].includes(ext) && bytes <= ORIGINAL_FALLBACK_BYTES;
}

export class LogoFetcher {
  readonly dir: string;
  private readonly deps: LogoDeps;
  private readonly onChange: () => void;
  /** Workspaces queued or running (`pending` / `fetching`). */
  private jobs = new Map<string, 'pending' | 'fetching'>();
  private queue: Promise<unknown> = Promise.resolve();
  /** The Workspace's names (herdr label, profile name), so a logo named after the product isn't taken for another brand. */
  private names = new Map<string, string[]>();
  /** Runs started, for tests. */
  runs = 0;

  constructor(onChange: () => void, deps: Partial<LogoDeps> = {}, dir = path.join(config.dataDir, 'logos')) {
    this.onChange = onChange;
    this.dir = dir;
    this.deps = { ...defaultDeps, ...deps };
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * The trigger, on every snapshot: a Workspace never seen (a new one, or an existing one with no logo yet: the
   * backfill) is queued once. Everything else is left alone; see `shouldFetch`.
   */
  observe(workspaces: { id: string; root: string | null; names?: (string | null | undefined)[] }[], profilable: (root: string) => boolean) {
    for (const ws of workspaces) {
      if (ws.names) this.names.set(ws.id, ws.names.filter((n): n is string => !!n));
      if (!ws.root || !profilable(ws.root) || !safeId(ws.id) || this.jobs.has(ws.id)) continue;
      if (shouldFetch(readRecord(ws.id), ws.root, this.deps.now(), (f) => fs.existsSync(path.join(this.dir, f)))) this.enqueue(ws.id, ws.root);
    }
  }

  /** "Refetch logo": run again now, whatever the record says. False when the Workspace can't have one. */
  refetch(id: string, root: string | null, profilable: (root: string) => boolean): boolean {
    if (!root || !profilable(root) || !safeId(id)) return false;
    if (!this.jobs.has(id)) this.enqueue(id, root);
    return true;
  }

  /** The wire shape for a Workspace, or undefined when it has no root to read. */
  logo(id: string, root: string | null): WorkspaceLogo | undefined {
    if (!root) return undefined;
    const job = this.jobs.get(id);
    const rec = readRecord(id);
    const current = rec && rec.root === root ? rec : null;
    if (!current && !job) return undefined;
    const found = current?.status === 'found' && current.file;
    return {
      status: job ?? current!.status,
      url: found ? `/api/workspaces/${encodeURIComponent(id)}/logo?v=${current.foundAt ?? 0}` : null,
      kind: current?.kind ?? null,
      source: current?.source ?? null,
      ground: found ? (current.ground ?? null) : null,
      foundAt: current?.foundAt ?? null,
      attemptedAt: current?.attemptedAt ?? null,
      error: current?.error ?? null,
    };
  }

  /** The file to serve: the 256 px PNG, or the original with `original` (or when there is no PNG). */
  file(id: string, root: string | null, original = false): { file: string; type: string } | null {
    const rec = readRecord(id);
    if (!rec || rec.root !== root || rec.status !== 'found') return null;
    const name = !original && rec.png ? rec.png : rec.file;
    if (!name) return null;
    const type = LOGO_TYPES[path.extname(name).toLowerCase()];
    const file = path.join(this.dir, name);
    return type && fs.existsSync(file) ? { file, type } : null;
  }

  /**
   * A per-Workspace manual logo: `file` (anywhere) is stored as the Workspace's logo, kind `manual`. Only for a repo
   * with no usable logo of its own; a later "Refetch logo" replaces it only if the run finds one.
   */
  async override(id: string, root: string, file: string): Promise<boolean> {
    const ext = path.extname(file).toLowerCase();
    if (!safeId(id) || !LOGO_TYPES[ext] || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    const saved = await this.store(id, file, ext);
    if (!saved) return false;
    const now = this.deps.now();
    writeRecord(id, { root, status: 'found', kind: 'manual', source: `override:${path.basename(file)}`, ...saved, foundAt: now, attemptedAt: now, error: null });
    this.onChange();
    return true;
  }

  /** Resolves once every queued run has finished (tests). */
  idle(): Promise<void> {
    return this.queue.then(() => {});
  }

  private enqueue(id: string, root: string) {
    this.jobs.set(id, 'pending');
    this.onChange();
    const run = this.queue.then(async () => {
      this.jobs.set(id, 'fetching');
      this.runs++;
      const attemptedAt = this.deps.now();
      const prev = readRecord(id);
      writeRecord(id, { ...(prev && prev.root === root ? prev : emptyRecord(root)), status: 'fetching', attemptedAt });
      this.onChange();
      let rec: LogoRecord;
      try {
        rec = { ...(await this.fetch(id, root)), attemptedAt, scan: SCAN_VERSION };
      } catch (err) {
        console.error(`[logo] ${id} ${root}:`, (err as Error).message);
        rec = { ...emptyRecord(root), status: 'failed', attemptedAt, error: (err as Error).message };
      }
      // A refetch that finds nothing keeps the logo it had: a flaky run never blanks a Workspace.
      if (rec.status !== 'found' && prev?.status === 'found' && prev.root === root && prev.file && fs.existsSync(path.join(this.dir, prev.file))) {
        rec = { ...prev, attemptedAt, error: rec.error, scan: SCAN_VERSION };
      }
      writeRecord(id, rec);
      this.jobs.delete(id);
      this.onChange();
    });
    this.queue = run.catch(() => {});
  }

  private async fetch(id: string, root: string): Promise<LogoRecord> {
    if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error("the Workspace's root is not a directory");
    const github = await this.deps.github(root).catch(() => null);
    let agentPaths: string[] = [];
    let agentError: string | null = null;
    try {
      agentPaths = await this.deps.agent(root, github);
    } catch (err) {
      // The scan still runs: a failed agent turn only loses what the agent alone would have found.
      agentError = (err as Error).message;
      console.error(`[logo] ${id}: the agent run failed, using the scan alone:`, agentError);
    }
    // The Workspace's own folder first; then, for a Workspace rooted inside a repo (`<repo>/server`), the repo's top,
    // where its app icon and logo live. Only then the GitHub organisation's avatar, which is the owner's, not the project's.
    const top = this.deps.repoTop(root);
    const scopes: [string, string[]][] = [[root, agentPaths]];
    if (top && path.resolve(top) !== path.resolve(root)) scopes.push([top, agentPaths.map((p) => path.resolve(root, p))]);
    for (const [scope, paths] of scopes) {
      for (const c of discoverLogos(scope, paths, this.names.get(id) ?? [])) {
        const real = insideRoot(scope, c.rel);
        if (!real) continue;
        const saved = await this.store(id, real, c.ext, c.kind === 'app-icon' && !c.layer);
        if (saved) return { root, status: 'found', kind: c.kind, source: c.rel, ...saved, foundAt: this.deps.now(), attemptedAt: null, error: null };
      }
    }
    if (github) {
      const avatar = await this.deps.avatar(github).catch(() => null);
      if (avatar) {
        const tmp = path.join(this.dir, `.${id}.download${avatar.ext}`);
        fs.writeFileSync(tmp, avatar.bytes);
        const saved = await this.store(id, tmp, avatar.ext);
        fs.rmSync(tmp, { force: true });
        if (saved) return { root, status: 'found', kind: 'github', source: `github:${github.split('/')[0]}`, ...saved, foundAt: this.deps.now(), attemptedAt: null, error: null };
      }
    }
    return { ...emptyRecord(root), status: 'none', error: agentError };
  }

  /**
   * Copy `src` in as `<id><ext>` and make `<id>-256.png` (an `.icns` with no converter: its own PNG; a full app icon:
   * without its clear margin). A raster that can't be normalised is still kept (served as
   * is); an SVG or ICNS that can't be is skipped, since clients can't draw those reliably. Off macOS, only a small
   * PNG/JPEG is kept that way (`keepOriginal`).
   */
  private async store(id: string, src: string, ext: string, appIcon = false): Promise<{ file: string; png: string | null; ground: LogoGround } | null> {
    const file = `${id}${ext}`;
    const png = `${id}-256.png`;
    // Temp names keep the extension: sips (and ImageMagick) read the format from it.
    const tmpFile = path.join(this.dir, `.${id}.tmp${ext}`);
    const tmpPng = path.join(this.dir, `.${id}-256.tmp.png`);
    try {
      fs.copyFileSync(src, tmpFile);
      let ok = await this.deps.normalize(tmpFile, tmpPng);
      // No converter (Linux without ImageMagick): an .icns still carries its PNGs; take the one nearest 256 px.
      if (!ok && ext === '.icns') {
        const inner = icnsPng(fs.readFileSync(tmpFile), NORMALIZED_PX);
        if (inner) (fs.writeFileSync(tmpPng, inner), (ok = true));
      }
      // A full app icon fills the client's tile: its clear margin (the macOS icon grid) is cropped off.
      const shown = ok ? tmpPng : ext === '.png' ? tmpFile : null;
      const trimmed = appIcon && shown ? trimMargin(fs.readFileSync(shown)) : null;
      if (trimmed) (fs.writeFileSync(tmpPng, trimmed), (ok = true));
      if (!ok && !keepOriginal(ext, fs.statSync(tmpFile).size, this.deps.platform)) {
        fs.rmSync(tmpFile, { force: true });
        return null;
      }
      for (const f of fs.readdirSync(this.dir)) {
        if (f.startsWith(`${id}.`) || f === png) fs.rmSync(path.join(this.dir, f), { force: true });
      }
      fs.renameSync(tmpFile, path.join(this.dir, file));
      if (ok) fs.renameSync(tmpPng, path.join(this.dir, png));
      const measured = ok ? path.join(this.dir, png) : ext === '.png' ? path.join(this.dir, file) : null;
      const ground = measured ? logoGround(fs.readFileSync(measured)) : null;
      return { file, png: ok ? png : null, ground };
    } catch (err) {
      console.error(`[logo] ${id}: storing ${src} failed:`, (err as Error).message);
      fs.rmSync(tmpFile, { force: true });
      fs.rmSync(tmpPng, { force: true });
      return null;
    }
  }
}

function emptyRecord(root: string): LogoRecord {
  return { root, status: 'none', kind: null, source: null, file: null, png: null, foundAt: null, attemptedAt: null, error: null };
}

function run(cmd: string, args: string[], timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, env: { ...process.env, PATH: SEARCH_PATH }, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
}

const defaultDeps: LogoDeps = {
  /** The same headless mechanism as the Workspace profiler: `acpx <agent> exec`, read-only tools, in the repo. */
  async agent(root, github) {
    const agent = backgroundHarness();
    const reply = await execPrompt(
      { agent, cwd: root, model: MODEL[agent], systemPrompt: SYSTEM_PROMPT, ttlSeconds: 1, timeoutSeconds: TIMEOUT_SECONDS, mcpConfig: null, readOnly: true },
      instructions(github),
    );
    const paths = readCandidates(reply);
    if (!paths) throw new Error("the agent's reply wasn't the JSON asked for");
    return paths;
  },
  github: remoteRepo,
  /** Through `gh` (the user's login, so private orgs work), falling back to the public API. */
  async avatar(github) {
    const [owner] = github.split('/');
    let info: { type?: string; avatar_url?: string } | null = null;
    const viaGh = await run('gh', ['api', `users/${owner}`], 10_000);
    if (viaGh) {
      try {
        info = JSON.parse(viaGh);
      } catch {
        info = null;
      }
    }
    if (!info) {
      const res = await fetch(`https://api.github.com/users/${encodeURIComponent(owner!)}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'shephrd' },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      info = (await res.json()) as { type?: string; avatar_url?: string };
    }
    if (info?.type !== 'Organization' || !info.avatar_url) return null;
    const img = await fetch(`${info.avatar_url}${info.avatar_url.includes('?') ? '&' : '?'}s=${NORMALIZED_PX}`, { signal: AbortSignal.timeout(8000) });
    const type = img.headers.get('content-type') ?? '';
    const ext = Object.entries(LOGO_TYPES).find(([, t]) => type.startsWith(t))?.[0];
    if (!img.ok || !ext || ext === '.svg') return null;
    const bytes = Buffer.from(await img.arrayBuffer());
    return bytes.length <= MAX_LOGO_BYTES ? { bytes, ext } : null;
  },
  /**
   * macOS `sips` renders SVG, ICNS, ICO, WebP and the rest; longest side 256 px. Elsewhere ImageMagick (`magick` v7 or
   * `convert` v6, from PATH) does the same, first frame only; without it, false (`keepOriginal` decides).
   */
  async normalize(src, dest) {
    const cmd = normalizeCommand(process.platform, src, dest);
    if (!cmd) return false;
    const out = await run(cmd[0]!, cmd.slice(1), 20_000);
    return out !== null && fs.existsSync(dest) && fs.statSync(dest).size > 0;
  },
  repoTop,
  now: () => Date.now(),
  platform: process.platform,
};

/** The command that writes a ≤256 px PNG of `src` to `dest` on this platform, or null when there is no tool. */
export function normalizeCommand(platform: NodeJS.Platform, src: string, dest: string, find: (bin: string) => string | null = which): string[] | null {
  const px = String(NORMALIZED_PX);
  if (platform === 'darwin') return ['/usr/bin/sips', '-s', 'format', 'png', '-Z', px, src, '--out', dest];
  const magick = find('magick') ?? find('convert');
  if (!magick) return null;
  // `-background none` before the read keeps an SVG transparent; `[0]` takes an ICO's first frame.
  return [magick, '-background', 'none', `${src}[0]`, '-resize', `${px}x${px}`, `png:${dest}`];
}
