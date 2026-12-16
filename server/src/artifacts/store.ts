import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Artifact, ArtifactAction, ArtifactFormat, ArtifactKind, PublishArtifactRequest } from '@shephrd/shared';
import { config } from '../config.ts';
import { db, parseJson } from '../store/db.ts';
import { markdownPage } from './markdown.ts';

/**
 * HTML artifacts on disk and in SQLite. A publish copies the agent's page (one `.html`, one `.md` rendered to HTML, a
 * folder with an `index.html`, or inline content) into `<dataDir>/artifacts/<workspaceId>/<id>/`, so the artifact
 * survives the Session's worktree being removed. The row (table `artifacts`) keeps the metadata as JSON.
 *
 * The source must sit inside one of the caller's `roots` (its checkout, its working directory, the Workspace root):
 * an artifact is served to a paired phone, so a publish can't be used to lift `~/.ssh` out of the Mac.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    orchestrator_id TEXT,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS artifacts_ws ON artifacts (workspace_id, updated_at);
`);

export const ARTIFACT_KINDS: readonly ArtifactKind[] = ['report', 'plan', 'mockup', 'dashboard', 'comparison', 'other'];
export const LIMITS = {
  files: Number(process.env.SHEPHRD_ARTIFACT_MAX_FILES ?? 200),
  bytes: Number(process.env.SHEPHRD_ARTIFACT_MAX_BYTES ?? 25 * 1024 * 1024),
  title: 140,
  summary: 400,
};

export class ArtifactError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Publisher {
  workspaceId: string;
  orchestratorId: string | null;
  ownerName: string | null;
  /** The Workspace agent may republish any artifact in its Workspace; a Project agent only its own. */
  isWorkspaceAgent: boolean;
  /** Directories a `path` must resolve inside (realpath'd). */
  roots: string[];
}

const ID = /^art-[0-9a-f]{12}$/;
export const isArtifactId = (id: string) => ID.test(id);
const newId = () => `art-${randomBytes(6).toString('hex')}`;

export function artifactsDir(workspaceId: string): string {
  if (!/^[\w.:-]+$/.test(workspaceId)) throw new ArtifactError(400, `bad workspace id ${workspaceId}`);
  return path.join(config.dataDir, 'artifacts', workspaceId.replace(/:/g, '_'));
}
export const artifactDir = (a: Pick<Artifact, 'id' | 'workspaceId'>) => path.join(artifactsDir(a.workspaceId), a.id);

export function getArtifact(id: string): Artifact | null {
  if (!isArtifactId(id)) return null;
  const row = db.prepare('SELECT json FROM artifacts WHERE id = ?').get(id) as { json: string } | undefined;
  return row ? parseJson<Artifact>(row.json) : null;
}

export function listArtifacts(workspaceId: string, opts: { orchestratorId?: string | null; limit?: number } = {}): Artifact[] {
  const rows = (
    opts.orchestratorId
      ? db.prepare('SELECT json FROM artifacts WHERE workspace_id = ? AND orchestrator_id = ? ORDER BY updated_at DESC LIMIT ?').all(workspaceId, opts.orchestratorId, opts.limit ?? 500)
      : db.prepare('SELECT json FROM artifacts WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?').all(workspaceId, opts.limit ?? 500)
  ) as { json: string }[];
  return rows.map((r) => parseJson<Artifact>(r.json));
}

/** Every artifact in every Workspace, newest first (the public host's index). */
export function listAllArtifacts(limit = 500): Artifact[] {
  const rows = db.prepare('SELECT json FROM artifacts ORDER BY updated_at DESC LIMIT ?').all(limit) as { json: string }[];
  return rows.map((r) => parseJson<Artifact>(r.json));
}

const isInside = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real path of `raw` (relative to `cwd`) when it is inside one of `roots`. */
export function resolveSource(raw: string, cwd: string | undefined, roots: string[]): string {
  const realRoots = roots.flatMap((r) => {
    try {
      return [fs.realpathSync(r)];
    } catch {
      return [];
    }
  });
  // A relative path resolves against the cwd the agent sent only when that is inside its roots; else its first root.
  const claimed = cwd && path.isAbsolute(cwd) ? path.resolve(cwd) : null;
  const base = claimed && roots.some((r) => isInside(claimed, path.resolve(r)) || realRoots.some((rr) => isInside(claimed, rr))) ? claimed : roots[0] ?? '/';
  const abs = path.resolve(base, raw);
  let real: string;
  try {
    real = fs.realpathSync(abs);
  } catch {
    throw new ArtifactError(400, `no such file: ${abs}`);
  }
  if (!realRoots.some((r) => isInside(real, r))) {
    throw new ArtifactError(403, `${abs} is outside your checkout (${realRoots.join(', ') || 'none known'}); write the artifact inside it`);
  }
  return real;
}

const HTML_EXT = /\.html?$/i;
const MD_EXT = /\.(md|markdown)$/i;

/** Every regular file under `dir`, relative, skipping dotfiles and anything that leaves the folder via a symlink. */
function walk(dir: string): { rel: string; size: number }[] {
  const out: { rel: string; size: number }[] = [];
  let bytes = 0;
  const visit = (sub: string) => {
    for (const e of fs.readdirSync(path.join(dir, sub), { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = sub ? `${sub}/${e.name}` : e.name;
      const full = path.join(dir, rel);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) visit(rel);
      else if (st.isFile()) {
        out.push({ rel, size: st.size });
        bytes += st.size;
        if (out.length > LIMITS.files) throw new ArtifactError(413, `more than ${LIMITS.files} files in ${dir}`);
        if (bytes > LIMITS.bytes) throw new ArtifactError(413, `${dir} is over ${Math.round(LIMITS.bytes / 1048576)} MB`);
      }
    }
  };
  visit('');
  return out;
}

const sniff = (content: string): ArtifactFormat => (/^\s*(<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]|<(div|section|main|style|table|svg)[\s>])/i.test(content) ? 'html' : 'markdown');

type Staged = { format: ArtifactFormat; files: number; bytes: number };

/** Write the artifact's files into `dest` (a fresh folder). */
function stage(req: PublishArtifactRequest, pub: Publisher, title: string, dest: string): Staged {
  fs.mkdirSync(dest, { recursive: true });
  const writePage = (text: string, format: ArtifactFormat): Staged => {
    const page = format === 'markdown' ? markdownPage(title, text) : text;
    if (Buffer.byteLength(page) > LIMITS.bytes) throw new ArtifactError(413, `the page is over ${Math.round(LIMITS.bytes / 1048576)} MB`);
    fs.writeFileSync(path.join(dest, 'index.html'), page);
    if (format === 'markdown') fs.writeFileSync(path.join(dest, 'source.md'), text);
    return { format, files: 1, bytes: Buffer.byteLength(page) };
  };

  if (typeof req.content === 'string') {
    if (!req.content.trim()) throw new ArtifactError(400, 'content is empty');
    return writePage(req.content, req.format ?? sniff(req.content));
  }
  const src = resolveSource(req.path!, req.cwd, pub.roots);
  const st = fs.statSync(src);
  if (st.isFile()) {
    if (st.size > LIMITS.bytes) throw new ArtifactError(413, `${src} is over ${Math.round(LIMITS.bytes / 1048576)} MB`);
    const format = req.format ?? (MD_EXT.test(src) ? 'markdown' : HTML_EXT.test(src) ? 'html' : null);
    if (!format) throw new ArtifactError(400, `${path.basename(src)}: publish an .html, .htm or .md file (or a folder with index.html)`);
    return writePage(fs.readFileSync(src, 'utf8'), format);
  }
  if (!st.isDirectory()) throw new ArtifactError(400, `${src} is not a file or folder`);
  const files = walk(src);
  if (!files.some((f) => f.rel === 'index.html')) {
    const md = files.find((f) => /^(index|readme)\.md$/i.test(f.rel));
    if (!md) throw new ArtifactError(400, `${src} has no index.html`);
  }
  let bytes = 0;
  for (const f of files) {
    const to = path.join(dest, f.rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(src, f.rel), to);
    bytes += f.size;
  }
  if (!files.some((f) => f.rel === 'index.html')) {
    const md = files.find((f) => /^(index|readme)\.md$/i.test(f.rel))!;
    const page = markdownPage(title, fs.readFileSync(path.join(src, md.rel), 'utf8'));
    fs.writeFileSync(path.join(dest, 'index.html'), page);
    return { format: 'markdown', files: files.length + 1, bytes: bytes + Buffer.byteLength(page) };
  }
  return { format: 'html', files: files.length, bytes };
}

/** Quick actions (`actions.ts`): at most 4, short labels, prompts of a sentence or two; `text` clips what the model reads. */
export const ACTION_LIMITS = { count: 4, label: 40, prompt: 600, text: 6000 };

/** One line of action text with whitespace collapsed, or null when empty or over `max`. */
export const cleanActionText = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\s+/g, ' ').trim();
  return s && s.length <= max ? s : null;
};

/**
 * A publish body's `suggestedActions`: undefined when absent, else 1–4 `{label, prompt}` (labels ≤ 40 characters,
 * prompts ≤ 600, duplicate labels dropped). Throws `ArtifactError(400)` on anything malformed, so the agent hears why.
 */
export function readSuggestedActions(raw: unknown): ArtifactAction[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new ArtifactError(400, 'suggestedActions is a list of {label, prompt}');
  if (raw.length > ACTION_LIMITS.count) throw new ArtifactError(400, `at most ${ACTION_LIMITS.count} suggestedActions`);
  const out: ArtifactAction[] = [];
  for (const a of raw) {
    const label = cleanActionText((a as ArtifactAction)?.label, ACTION_LIMITS.label);
    const prompt = cleanActionText((a as ArtifactAction)?.prompt, ACTION_LIMITS.prompt);
    if (!label) throw new ArtifactError(400, `each suggested action needs a label of 1–${ACTION_LIMITS.label} characters`);
    if (!prompt) throw new ArtifactError(400, `each suggested action needs a prompt of 1–${ACTION_LIMITS.prompt} characters`);
    if (!out.some((o) => o.label.toLowerCase() === label.toLowerCase())) out.push({ label, prompt });
  }
  return out.length ? out : undefined;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Validate a publish body; throws `ArtifactError(400)`. */
export function readPublish(body: unknown): PublishArtifactRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() ? (b[k] as string) : undefined);
  const out: PublishArtifactRequest = { title: (str('title') ?? '').trim() };
  if (!out.title) throw new ArtifactError(400, 'title is required');
  out.title = clip(out.title, LIMITS.title);
  if (str('path')) out.path = str('path');
  if (typeof b.content === 'string') out.content = b.content;
  const hasPath = !!out.path;
  const hasContent = out.content !== undefined;
  if (hasPath === hasContent) throw new ArtifactError(400, 'give exactly one of path and content');
  if (b.format !== undefined) {
    if (b.format !== 'html' && b.format !== 'markdown') throw new ArtifactError(400, 'format is html or markdown');
    out.format = b.format;
  }
  if (b.kind !== undefined) {
    if (!ARTIFACT_KINDS.includes(b.kind as ArtifactKind)) throw new ArtifactError(400, `kind is one of ${ARTIFACT_KINDS.join(', ')}`);
    out.kind = b.kind as ArtifactKind;
  }
  if (str('summary')) out.summary = clip(str('summary')!.trim(), LIMITS.summary);
  if (str('id')) out.id = str('id')!.trim();
  if (str('cwd')) out.cwd = str('cwd');
  const actions = readSuggestedActions(b.suggestedActions);
  if (actions) out.suggestedActions = actions;
  return out;
}

/** Publish (or republish over `req.id`). The new files are staged next to the old ones and swapped in by rename. */
export function publishArtifact(req: PublishArtifactRequest, pub: Publisher, now = Date.now()): { artifact: Artifact; replaced: boolean } {
  let prev: Artifact | null = null;
  if (req.id) {
    prev = getArtifact(req.id);
    if (!prev || prev.workspaceId !== pub.workspaceId) throw new ArtifactError(404, `no artifact ${req.id} in this Workspace`);
    if (!pub.isWorkspaceAgent && prev.orchestratorId !== pub.orchestratorId) throw new ArtifactError(403, `${req.id} belongs to ${prev.ownerName ?? 'another agent'}`);
  }
  const id = prev?.id ?? newId();
  const base = artifactsDir(pub.workspaceId);
  const dest = path.join(base, id);
  const tmp = path.join(base, `.${id}-${now}-${randomBytes(3).toString('hex')}`);
  let staged: Staged;
  try {
    staged = stage(req, pub, req.title, tmp);
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw err;
  }
  if (fs.existsSync(dest)) {
    const old = `${tmp}.old`;
    fs.renameSync(dest, old);
    fs.renameSync(tmp, dest);
    fs.rmSync(old, { recursive: true, force: true });
  } else fs.renameSync(tmp, dest);

  const artifact: Artifact = {
    id,
    workspaceId: pub.workspaceId,
    orchestratorId: prev ? prev.orchestratorId : pub.orchestratorId,
    ownerName: prev ? prev.ownerName : pub.ownerName,
    title: req.title,
    kind: req.kind ?? prev?.kind ?? 'report',
    format: staged.format,
    summary: req.summary ?? prev?.summary ?? null,
    files: staged.files,
    bytes: staged.bytes,
    version: (prev?.version ?? 0) + 1,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
    path: `/api/artifacts/${id}/`,
  };
  // Actions belong to the content they were written for: a republish without them falls back to generated ones.
  if (req.suggestedActions?.length) artifact.suggestedActions = req.suggestedActions;
  db.prepare('INSERT OR REPLACE INTO artifacts (id, workspace_id, orchestrator_id, updated_at, json) VALUES (?, ?, ?, ?, ?)').run(
    id,
    artifact.workspaceId,
    artifact.orchestratorId,
    now,
    JSON.stringify(artifact),
  );
  return { artifact, replaced: !!prev };
}

/**
 * The file an artifact URL asks for, or null. `rel` is the path after `/api/artifacts/<id>/` (empty = the entry page).
 * Refuses `..`, dotfiles, absolute paths and anything whose real path leaves the artifact's folder.
 */
export const READ_MAX_CHARS = 150_000;
const READABLE = /\.(html?|md|markdown|txt|json|csv|css|js|mjs|svg)$/i;

/**
 * An artifact's content as text, for an agent that can't open the page (a cloud Session's box): the Markdown source when
 * it was published as Markdown (`source.md`), else the entry page, or `file` (a path inside the artifact, same rules as
 * the URL). Text types only; clipped to `READ_MAX_CHARS` with `truncated` set.
 */
export function readArtifact(a: Artifact, file?: string): { file: string; text: string; truncated: boolean } | null {
  const rel = file || (a.format === 'markdown' && artifactFile(a, 'source.md') ? 'source.md' : 'index.html');
  const full = artifactFile(a, rel);
  if (!full || !READABLE.test(full)) return null;
  const text = fs.readFileSync(full, 'utf8');
  return { file: rel, text: text.slice(0, READ_MAX_CHARS), truncated: text.length > READ_MAX_CHARS };
}

export function artifactFile(a: Artifact, rel: string): string | null {
  const parts = (rel || 'index.html').split('/').filter((p) => p !== '');
  if (!parts.length) parts.push('index.html');
  if (parts.some((p) => p === '..' || p === '.' || p.startsWith('.') || p.includes('\\') || p.includes('\0'))) return null;
  const root = artifactDir(a);
  let full = path.join(root, ...parts);
  try {
    if (fs.statSync(full).isDirectory()) full = path.join(full, 'index.html');
    const real = fs.realpathSync(full);
    if (!isInside(real, fs.realpathSync(root)) || !fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** A compact line per artifact, for agents. */
export function compactArtifact(a: Artifact) {
  return {
    id: a.id,
    title: a.title,
    kind: a.kind,
    format: a.format,
    owner: a.ownerName,
    version: a.version,
    files: a.files,
    summary: a.summary,
    updatedAt: new Date(a.updatedAt).toISOString(),
  };
}
