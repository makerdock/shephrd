import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Idea, IdeaItem, IdeaItemId, ScreenPrompt } from '@shephrd/shared';
import { IDEA_ITEMS, LEGACY_BRAND_LABEL, hasLanding, itemsOf, parseIdeaMd, safeRelative, type IdeaItemSpec } from './idea-md.ts';
import { DESIGN_PREVIEW, DOC_PREVIEW_ITEMS, previewPath, usablePreview } from './preview.ts';
import { allIdeaArchive, allStoredIdeas, getIdeaArchive, getIdeaNote, getStoredIdea, listIdeaNotes, type IdeaArchiveRow, type IdeaNote, type StoredIdea } from './store.ts';

/**
 * The ideas home: one folder (`SHEPHRD_IDEAS_DIR`, default `~/Documents/code/expeiremnts` — that spelling is the user's
 * real folder) that also holds unrelated folders and files. Only a direct child folder with an `IDEA.md` file is an
 * idea; everything else there is ignored and never modified. The folder must resolve (through symlinks) to somewhere
 * inside the home directory.
 *
 * `IdeasHome` builds each `Idea` from its IDEA.md (name, pitch, which items are done), the files its items point at,
 * and the stored state (`store.ts`), and polls cheaply (a few `stat`s per idea every 2 s) so a change on disk, by an
 * agent or by hand, reaches the apps as the SSE `ideas` event.
 */

export class IdeaError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The configured ideas folder, unresolved. */
export function ideasDirSetting(): string {
  const v = process.env.SHEPHRD_IDEAS_DIR?.trim();
  if (!v) return path.join(os.homedir(), 'Documents', 'code', 'expeiremnts');
  return v === '~' ? os.homedir() : v.startsWith('~/') ? path.join(os.homedir(), v.slice(2)) : v;
}

const realOrNull = (p: string): string | null => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** `child` is strictly inside `parent` (both real paths). */
export const isInside = (child: string, parent: string) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/**
 * The ideas folder's real path, or null when it doesn't exist yet. Throws (500) when it is set to something outside
 * the home directory or that isn't a folder: nothing is read there.
 */
export function resolveIdeasDir(raw = ideasDirSetting(), home = os.homedir()): string | null {
  if (!path.isAbsolute(raw) || raw.includes('\0')) throw new IdeaError(500, 'SHEPHRD_IDEAS_DIR must be an absolute path');
  const realHome = realOrNull(home) ?? path.resolve(home);
  const real = realOrNull(raw);
  if (!real) {
    // Not there yet: only a path that would land inside home may be created later.
    if (!isInside(path.resolve(raw), path.resolve(home)) && !isInside(path.resolve(raw), realHome)) throw new IdeaError(500, 'The ideas folder must be inside your home folder');
    return null;
  }
  if (!isInside(real, realHome)) throw new IdeaError(500, 'The ideas folder must be inside your home folder');
  if (!fs.statSync(real).isDirectory()) throw new IdeaError(500, `${raw} is not a folder`);
  return real;
}

/** A folder name that can be an idea id: one plain path segment, no dotfile, no separators or NUL. */
export function validIdeaId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 255 && !id.startsWith('.') && !/[\\/\0]/.test(id);
}

/** An idea's folder (real path), only when it is a real direct child of `dir` holding an IDEA.md file. */
export function ideaRoot(dir: string, id: string): string | null {
  if (!validIdeaId(id)) return null;
  const p = path.join(dir, id);
  try {
    if (!fs.lstatSync(p).isDirectory()) return null; // a symlinked folder is never an idea
    const real = fs.realpathSync(p);
    if (path.dirname(real) !== dir) return null;
    const md = path.join(real, 'IDEA.md');
    if (!fs.lstatSync(md).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

/** The ids of every idea in `dir`, sorted. */
export function scanIdeas(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && validIdeaId(e.name) && ideaRoot(dir, e.name))
    .map((e) => e.name)
    .sort();
}

/** The largest IDEA.md read; past it the file is read up to here (a checklist sits near the top). */
const MAX_IDEA_MD = 256 * 1024;

export function readIdeaMd(root: string): string {
  const fd = fs.openSync(path.join(root, 'IDEA.md'), 'r');
  try {
    const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, MAX_IDEA_MD));
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/i;
const MAX_FILES = 100;

/**
 * The files an item's path names that exist now, idea-relative: the file itself, or a folder's files (three levels,
 * no dotfiles, no symlinks, no `node_modules`, at most 100), sorted.
 */
export function itemFiles(root: string, rel: string): string[] {
  const safe = safeRelative(rel);
  if (!safe) return [];
  const clean = safe.replace(/\/+$/, '');
  const full = path.join(root, clean);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
    // A symlinked folder on the way (`docs -> /elsewhere`) would lead out of the idea.
    if (!isInside(fs.realpathSync(full), fs.realpathSync(root))) return [];
  } catch {
    return [];
  }
  if (st.isFile()) return [clean];
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  const walk = (dir: string, relDir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_FILES || e.name.startsWith('.') || e.name === 'node_modules') continue;
      const r = `${relDir}/${e.name}`;
      if (e.isFile()) out.push(r);
      else if (e.isDirectory() && depth < 3) walk(path.join(dir, e.name), r, depth + 1);
    }
  };
  walk(full, clean, 1);
  return out;
}

/** An item's files: those its path names (`itemFiles`), or only its `outputs` under that path (the landing page's). */
export function specFiles(root: string, spec: Pick<IdeaItemSpec, 'outputs'>, rel: string): string[] {
  if (!spec.outputs) return itemFiles(root, rel);
  const base = rel.replace(/\/+$/, '');
  return spec.outputs.flatMap((o) => itemFiles(root, `${base}/${o}`));
}

/**
 * The one file an item produced, among its existing `files`: the doc itself, the landing page's `LANDING.md`, the
 * brand's `DESIGN.md` (an older idea's brand has only `CHOSEN.md`). Null when it is not there.
 */
export function outputOf(spec: Pick<IdeaItemSpec, 'id' | 'outputs'>, rel: string, files: readonly string[]): string | null {
  const base = rel.replace(/\/+$/, '');
  const candidates = spec.outputs ? spec.outputs.filter((o) => /\.md$/i.test(o)).map((o) => `${base}/${o}`) : spec.id === 'brand' ? [`${base}/DESIGN.md`, `${base}/CHOSEN.md`] : [base];
  return candidates.find((c) => files.includes(c)) ?? null;
}

/** The URL `GET /api/ideas/:id/files/<path>` serves a file at. */
export const ideaFileUrl = (id: string, rel: string) => `/api/ideas/${encodeURIComponent(id)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`;

const mtime = (p: string) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * An item's preview URL (preview.ts): a doc step's `previews/<DOC>.png` beside its doc, the brand's design-system sheet,
 * else its first image (the landing page's desktop shot, a logo). Null when it has none yet.
 */
export function previewOf(root: string, id: string, item: IdeaItemId, rel: string, files: readonly string[]): string | null {
  const own = DOC_PREVIEW_ITEMS.includes(item) ? previewPath(rel) : item === 'brand' ? DESIGN_PREVIEW : null;
  if (own && safeRelative(own) && usablePreview(path.join(root, own))) return ideaFileUrl(id, own);
  const first = files.find((f) => /\.(png|jpe?g|gif|webp)$/i.test(f));
  return first ? ideaFileUrl(id, first) : null;
}

/** One idea, from its folder, IDEA.md and stored state. `agentPaneId`: its live planning agent, if any. */
export function buildIdea(root: string, id: string, stored: StoredIdea | null, agentPaneId: string | null, stuck: ScreenPrompt | null = null): Idea {
  const parsed = parseIdeaMd(readIdeaMd(root), id);
  // Activity on disk (archive.ts's stale rule): IDEA.md and the files its items point at, never the stored row.
  let onDisk = mtime(path.join(root, 'IDEA.md'));
  let updated = Math.max(onDisk, stored?.updatedAt ?? 0);
  // Research and Landing page only when its IDEA.md names them: an older idea keeps its four (idea-md.ts `itemsOf`).
  const legacyBrand = !hasLanding(parsed);
  const items = itemsOf(parsed).map((spec): IdeaItem => {
    const p = parsed.items[spec.id];
    const s = stored?.items?.[spec.id];
    const files = specFiles(root, spec, p.path);
    for (const f of files) onDisk = Math.max(onDisk, mtime(path.join(root, f)));
    updated = Math.max(updated, onDisk);
    const media = files.filter((f) => IMAGE.test(f)).map((f) => ideaFileUrl(id, f));
    const preview = previewOf(root, id, spec.id, p.path, files);
    return {
      id: spec.id,
      label: spec.id === 'brand' && legacyBrand ? LEGACY_BRAND_LABEL : spec.label,
      status: p.checked ? 'done' : (s?.status ?? 'todo'),
      files,
      artifactId: s?.artifactId ?? null,
      detail: s?.detail ?? null,
      progress: s?.progress ?? null,
      ...(s?.stuck ? { stuck: s.stuck } : {}),
      paneId: s?.paneId ?? null,
      startedAt: s?.startedAt ? new Date(s.startedAt).toISOString() : null,
      // Only the brand's logos are drawn by a Codex tab (all of an older idea's brand step); every other item runs on the planning agent.
      agent: s?.paneId ? (spec.id === 'brand' && (legacyBrand || s.phase === 'logos') ? 'codex' : 'planning') : null,
      output: outputOf(spec, p.path, files),
      ...(media.length ? { media } : {}),
      ...(preview ? { preview } : {}),
      // Its agent is stuck on a terminal prompt: "Needs you", not "Working".
      // Screens' mockups run on their own Codex tab after Screens is approved (checked): stuck there, Screens needs you too.
      ...(stuck && ((!p.checked && s?.status === 'working' && s.paneId === stuck.paneId) || (s?.mockups && !s.mockups.finished && s.mockups.paneId === stuck.paneId)) ? { needsYou: true } : {}),
    };
  });
  let created = stored?.createdAt ?? 0;
  if (!created) {
    try {
      const st = fs.statSync(root);
      created = st.birthtimeMs || st.ctimeMs;
    } catch {
      created = updated;
    }
  }
  return {
    id,
    name: parsed.name,
    pitch: parsed.pitch,
    root,
    items,
    done: items.filter((i) => i.status === 'done').length,
    agentPaneId,
    needsYou: stuck,
    ...(stored?.brandOptions ? { brandOptions: stored.brandOptions } : {}),
    brandChoice: stored?.brandChoice ?? null,
    estimate: stored?.estimate ?? null,
    graduatedTo: stored?.graduatedTo ?? null,
    stage: stored?.graduatedTo ? 'graduated' : 'active',
    createdAt: new Date(created).toISOString(),
    updatedAt: new Date(updated || created).toISOString(),
    ...(onDisk ? { lastActivityAt: new Date(onDisk).toISOString() } : {}),
  };
}

/** A note idea (#96) as an `Idea`: `stage: 'note'`, no folder, the note as its pitch, every item to do. */
export function noteIdea(n: IdeaNote): Idea {
  return {
    id: n.id,
    name: n.title,
    pitch: n.note,
    root: null,
    stage: 'note',
    items: IDEA_ITEMS.map((spec): IdeaItem => ({ id: spec.id, label: spec.label, status: 'todo', files: [] })),
    done: 0,
    agentPaneId: null,
    brandChoice: null,
    estimate: null,
    graduatedTo: null,
    createdAt: new Date(n.createdAt).toISOString(),
    updatedAt: new Date(n.updatedAt).toISOString(),
    // A note's activity is its last edit.
    lastActivityAt: new Date(n.updatedAt).toISOString(),
  };
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);

/**
 * An idea with its archive state (archive.ts) and its full `lastActivityAt`: the newest of what it was built with (its
 * files on disk, or a note's last edit), its last agent turn on record (`row.lastAgentAt`) and its live agents' latest
 * (`liveAgentAt`). A graduated idea whose folder moved out falls back to its graduation time.
 */
export function withArchive(idea: Idea, row: IdeaArchiveRow | null | undefined, liveAgentAt = 0): Idea {
  const base = idea.lastActivityAt ? Date.parse(idea.lastActivityAt) : idea.graduatedTo ? Date.parse(idea.graduatedTo.at) : 0;
  const last = Math.max(base || 0, row?.lastAgentAt ?? 0, liveAgentAt);
  return {
    ...idea,
    lastActivityAt: iso(last) ?? idea.updatedAt,
    archived: row?.archivedAt && row.reason ? { at: iso(row.archivedAt)!, reason: row.reason } : null,
    unarchivedAt: iso(row?.unarchivedAt),
  };
}

/**
 * A file under an idea that `GET /api/ideas/:id/files/<path>` may serve: images and Markdown only, inside the idea
 * folder. Refuses `..`, `.`, dotfiles, backslashes, NUL, and anything whose real path leaves the idea folder.
 */
export function ideaFile(root: string, rel: string): string | null {
  const parts = rel.split('/');
  if (!parts.length || parts.some((p) => p === '' || p === '..' || p === '.' || p.startsWith('.') || p.includes('\\') || p.includes('\0'))) return null;
  if (!/\.(png|jpe?g|gif|webp|svg|md)$/i.test(parts[parts.length - 1]!)) return null;
  try {
    const real = fs.realpathSync(path.join(root, ...parts));
    if (!isInside(real, root) || !fs.statSync(real).isFile()) return null;
    return real;
  } catch {
    return null;
  }
}

export interface IdeasHomeOptions {
  /** The ideas folder, unresolved (default `ideasDirSetting()`, read on every scan). */
  dir?: () => string;
  home?: string;
  /** Each idea's live planning agent pane (from the herdr snapshot). */
  agentPanes?: () => Map<string, string>;
  pollMs?: number;
}

/**
 * Every idea, rebuilt on demand, and a cheap poll that emits `ideas` (the whole list) when anything an idea is built
 * from changed: the folder list, each IDEA.md, the files its items point at, its stored row, its agent pane.
 */
export class IdeasHome extends EventEmitter {
  private opts: IdeasHomeOptions;
  private timer: NodeJS.Timeout | null = null;
  private signature = '';

  constructor(opts: IdeasHomeOptions = {}) {
    super();
    this.opts = opts;
  }

  /** Point it elsewhere (tests: a temp ideas folder and home). */
  configure(opts: IdeasHomeOptions) {
    this.opts = { ...this.opts, ...opts };
    this.signature = '';
  }

  /** Set by the server once Fleet is up: the idea agents it can see. */
  agentPanes: (() => Map<string, string>) | null = null;

  /** Set by the server once Fleet is up: each idea's newest agent activity (ms), over all its agents' panes. */
  agentActivity: (() => Map<string, number>) | null = null;

  /** Set by the idea pipeline: the terminal prompt one of an idea's agents is stuck on (`Idea.needsYou`). */
  stuckOf: ((id: string) => ScreenPrompt | null) | null = null;

  /** The ideas folder's real path, or null while it doesn't exist. Throws `IdeaError` when misconfigured. */
  dir(): string | null {
    return resolveIdeasDir(this.opts.dir?.() ?? ideasDirSetting(), this.opts.home ?? os.homedir());
  }

  private panes(): Map<string, string> {
    return (this.opts.agentPanes ?? this.agentPanes)?.() ?? new Map();
  }

  /** The live agent pane of an idea, else none (a stored pane that is gone doesn't count). */
  private agentOf(id: string, stored: StoredIdea | null, live: Map<string, string>): string | null {
    const pane = live.get(id);
    if (pane) return pane;
    return stored?.agentPaneId && [...live.values()].includes(stored.agentPaneId) ? stored.agentPaneId : null;
  }

  private activity(): Map<string, number> {
    try {
      return this.agentActivity?.() ?? new Map();
    } catch {
      return new Map();
    }
  }

  /**
   * Every idea, newest first: note ideas (store.ts) and the folders of the ideas folder, graduated ones included, and
   * archived ones too (`Idea.archived`): the apps hide those from the list and show them under "N archived" and ⌘K.
   */
  list(): Idea[] {
    const notes = listIdeaNotes().map(noteIdea);
    const rows = allIdeaArchive();
    const live = this.activity();
    return [...notes, ...this.folderIdeas()]
      .map((i) => withArchive(i, rows.get(i.id), live.get(i.id)))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  private folderIdeas(): Idea[] {
    const dir = this.dir();
    if (!dir) return [];
    const stored = allStoredIdeas();
    const live = this.panes();
    const out: Idea[] = [];
    for (const id of scanIdeas(dir)) {
      const root = ideaRoot(dir, id);
      if (!root) continue;
      try {
        out.push(buildIdea(root, id, stored.get(id) ?? null, this.agentOf(id, stored.get(id) ?? null, live), this.stuckOf?.(id) ?? null));
      } catch (err) {
        console.error(`[ideas] reading ${id} failed:`, (err as Error).message);
      }
    }
    // Graduated ideas whose folder moved out (graduate.ts): their record, so the list still shows them as graduated.
    const listed = new Set(out.map((i) => i.id));
    for (const s of stored.values()) {
      const g = graduatedIdea(s);
      if (g && !listed.has(g.id)) out.push(g);
    }
    return out;
  }

  /** An idea in the ideas folder, else a graduated one whose folder moved out (its record), else a note idea, else null. */
  get(id: string): Idea | null {
    const idea = this.bare(id);
    return idea && withArchive(idea, getIdeaArchive(id), this.activity().get(id));
  }

  private bare(id: string): Idea | null {
    const dir = this.dir();
    const root = dir ? ideaRoot(dir, id) : null;
    const stored = getStoredIdea(id);
    if (!root) {
      const note = getIdeaNote(id);
      return graduatedIdea(stored) ?? (note ? noteIdea(note) : null);
    }
    return buildIdea(root, id, stored, this.agentOf(id, stored, this.panes()), this.stuckOf?.(id) ?? null);
  }

  /** The idea folder's real path, or null. */
  root(id: string): string | null {
    const dir = this.dir();
    return dir ? ideaRoot(dir, id) : null;
  }

  /** What every idea is built from, cheaply: names, sizes and mtimes, stored rows, agent panes. */
  private currentSignature(): string {
    const notes = listIdeaNotes()
      .map((n) => `${n.id}:${n.updatedAt}`)
      .join(',');
    const archive = [...allIdeaArchive().values()].map((r) => `${r.id}:${r.archivedAt ?? ''}:${r.unarchivedAt ?? ''}`).join(',');
    return `${notes}\n${archive}\n${this.folderSignature()}`;
  }

  private folderSignature(): string {
    let dir: string | null;
    try {
      dir = this.dir();
    } catch {
      return 'misconfigured';
    }
    if (!dir) return 'missing';
    const stored = allStoredIdeas();
    const live = this.panes();
    const parts: string[] = [];
    for (const id of scanIdeas(dir)) {
      const root = path.join(dir, id);
      const md = path.join(root, 'IDEA.md');
      let size = 0;
      try {
        size = fs.statSync(md).size;
      } catch {
        // gone between the scan and here
      }
      const dirs = ['docs', 'design', 'design/brand', 'design/screens', 'research', 'landing', 'landing/shots'].map((d) => mtime(path.join(root, d)));
      let paths = '';
      try {
        const parsed = parseIdeaMd(readIdeaMd(root), id);
        paths = `${parsed.name}|${parsed.pitch.length}|${IDEA_ITEMS.map((s) => `${parsed.items[s.id].checked ? 'x' : ' '}${parsed.items[s.id].path}:${mtime(path.join(root, parsed.items[s.id].path))}`).join(',')}`;
      } catch {
        // unreadable: the mtime and size above still move when it changes
      }
      parts.push(`${id}|${mtime(md)}|${size}|${dirs.join(',')}|${paths}|${stored.get(id)?.updatedAt ?? 0}|${live.get(id) ?? ''}|${this.stuckOf?.(id)?.id ?? ''}`);
    }
    return parts.join('\n');
  }

  /** Recompute now and emit `ideas` if anything changed (or always, with `force`). */
  check(force = false) {
    const sig = this.currentSignature();
    if (!force && sig === this.signature) return;
    this.signature = sig;
    let ideas: Idea[];
    try {
      ideas = this.list();
    } catch (err) {
      return void console.error('[ideas] listing failed:', (err as Error).message);
    }
    this.emit('ideas', ideas);
  }

  start() {
    if (this.timer) return;
    this.signature = this.currentSignature();
    this.timer = setInterval(() => this.check(), this.opts.pollMs ?? 2000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** A graduated idea's record (`StoredIdea.graduatedIdea`) with its current `graduatedTo`, or null. */
export function graduatedIdea(stored: StoredIdea | null | undefined): Idea | null {
  if (!stored?.graduatedTo || !stored.graduatedIdea) return null;
  return { ...stored.graduatedIdea, id: stored.id, agentPaneId: null, graduatedTo: stored.graduatedTo, stage: 'graduated' };
}

/** The server's one ideas home (wired to Fleet and the SSE stream in index.ts). */
export const ideasHome = new IdeasHome();
