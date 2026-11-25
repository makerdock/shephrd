import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { newIdeaMd } from './idea-md.ts';
import { IdeaError, isInside } from './home.ts';
import { heuristicName, heuristicNamer, type IdeaNamer } from './naming.ts';
import { getStoredIdea, updateStoredIdea } from './store.ts';

/**
 * A new idea from a description (`POST /api/ideas`, the MCP tool `start_idea_from_description`): a new folder in the
 * ideas home named by a slug of its name, made a git repo (`git init -b main`, no commit), with an IDEA.md (the name,
 * the description's first paragraph as the pitch, the four unchecked items) and `docs/brief/DESCRIPTION.md` (the whole
 * description, plus the attached images copied to `docs/brief/`). No Workspace is made: the idea gets its planning agent
 * in the hidden `Ideas` herdr workspace (`agent.ts`).
 *
 * The folder name is checked like any path a phone can send: `[a-z0-9-]`, 1–48 characters, never an existing entry
 * (`-2`, `-3`… on a collision, and `mkdir` itself refuses one that appeared meanwhile), and its real path must be a
 * direct child of the ideas folder (no symlink escape).
 */

const run = promisify(execFile);

export const MAX_DESCRIPTION = 20_000;
export const MAX_NAME = 120;

/** `[a-z0-9-]`, 1–48 characters, no leading/trailing/double dash; `idea` when nothing is left. */
export function slugify(s: string): string {
  const slug = s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'idea';
}

const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** `base`, else `base-2`, `base-3`…, the first that names nothing in `dir` (kept within 48 characters). */
export function freeSlug(dir: string, base: string, taken: (p: string) => boolean = exists): string {
  if (!taken(path.join(dir, base))) return base;
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`;
    const s = `${base.slice(0, 48 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken(path.join(dir, s))) return s;
  }
  throw new IdeaError(409, 'Too many ideas with that name');
}

/**
 * A name from the description without a model: its first line, without Markdown marks, cut at a sentence end, minus
 * the filler in front ("I want to build a"), up to 6 words (`naming.ts` `heuristicName`).
 */
export function nameFromDescription(description: string): string {
  return heuristicName(description);
}

/** The slug for a name: the namer's slug hint when it spells the same name (`fern-friend` for "Fern Friend"), else the name's. */
export function slugForName(name: string, hint: string | null = null): string {
  const own = slugify(name);
  if (!hint) return own;
  const h = slugify(hint);
  return h !== 'idea' && h.replace(/-/g, '') === own.replace(/-/g, '') ? h : own;
}

/** The description's first paragraph, on one line, at most 600 characters. */
export function pitchFromDescription(description: string): string {
  const para = description.trim().split(/\r?\n\s*\r?\n/)[0] ?? '';
  const one = para.replace(/\s*\r?\n\s*/g, ' ').trim();
  return one.length > 600 ? `${one.slice(0, 599).replace(/\s+\S*$/, '')}…` : one;
}

/** Lower case, one space, without a trailing ellipsis or punctuation: for comparing a name with a description. */
const plainWords = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/(?:…|\.{3}|[.!?,;:])+$/u, '')
    .trim();

/** Words a typed name can have and still be kept when it is also how the description starts ("Fern Friend: …"). */
const ECHO_WORDS = 4;

/**
 * True when `name` is the description echoed back rather than a name someone typed: more than `ECHO_WORDS` words and
 * the start of the description (case and spacing aside, a trailing "…" allowed). That is a note's title (the whole
 * jotted line, `notes.ts` `startNote`), or a name an agent or a form filled in from the description. Such a name goes
 * through the namer like no name at all; a short one ("Fern Friend") is kept even when the description opens with it.
 */
export function autoFilledName(name: string, description: string): boolean {
  const n = plainWords(name);
  if (!n || n.split(' ').length <= ECHO_WORDS) return false;
  return plainWords(description).startsWith(n) || plainWords(description.split(/\r?\n/)[0] ?? '') === n;
}

/** The checked request, or an `IdeaError` (400). */
export function readNewIdea(body: unknown): { description: string; name: string | null; attachments: unknown } {
  const b = (body ?? {}) as Record<string, unknown>;
  const description = typeof b.description === 'string' ? b.description.trim() : '';
  if (!description) throw new IdeaError(400, 'description is required');
  if (description.length > MAX_DESCRIPTION) throw new IdeaError(400, `description is over ${MAX_DESCRIPTION} characters`);
  if (description.includes('\0')) throw new IdeaError(400, 'description must not contain NUL');
  let name: string | null = null;
  if (b.name !== undefined && b.name !== null) {
    if (typeof b.name !== 'string') throw new IdeaError(400, 'name must be a string');
    const n = b.name.trim();
    if (n.length > MAX_NAME) throw new IdeaError(400, `name is over ${MAX_NAME} characters`);
    // A name becomes a folder: refuse what looks like a path rather than quietly slugging it away.
    if (n.includes('\0') || n.includes('/') || n.includes('\\') || n.includes('..')) throw new IdeaError(400, 'name must not contain /, \\, .. or NUL');
    name = n || null;
  }
  return { description, name, attachments: b.attachments };
}

export interface CreatedIdea {
  id: string;
  root: string;
  name: string;
  description: string;
}

/**
 * Make the idea's folder in `dir` (the ideas folder's real path). `pitch` overrides the one taken from the description
 * (a note idea's note, `notes.ts`). `attachments` are already-checked real paths of
 * uploads (`attachmentPaths`). A name the request gives is kept as it is; without one, `namer` names the idea from the
 * description (`newIdea` passes the AI namer, `naming.ts`; the default is the heuristic) and the folder, IDEA.md and
 * the agent's tab all use that name. A "name" that only echoes the description (`autoFilledName`: a jotted note's
 * whole line) counts as no name. Throws `IdeaError`; a half-made folder is removed.
 */
export async function createIdea(
  dir: string,
  req: { description: string; name: string | null; pitch?: string | null },
  attachments: readonly string[] = [],
  now = Date.now(),
  namer: IdeaNamer = heuristicNamer,
): Promise<CreatedIdea> {
  const typed = req.name && !autoFilledName(req.name, req.description) ? req.name : null;
  const named = typed ? { name: typed, slug: null } : await namer(req.description);
  const name = named.name;
  const base = slugForName(name, named.slug);
  let id = '';
  let root = '';
  // A folder that appeared between the free-name check and mkdir: take the next name.
  for (let tries = 0; tries < 5 && !root; tries++) {
    // A graduated idea keeps its id (its record in the store, graduate.ts): a new idea never takes it.
    id = freeSlug(dir, base, (p) => exists(p) || !!getStoredIdea(path.basename(p))?.graduatedTo);
    const p = path.join(dir, id);
    try {
      fs.mkdirSync(p);
      root = p;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  if (!root) throw new IdeaError(409, 'Could not find a free folder name');
  try {
    const real = fs.realpathSync(root);
    if (path.dirname(real) !== dir || !isInside(real, dir)) throw new IdeaError(400, 'The new folder resolved outside the ideas folder');
    root = real;
    await run('git', ['init', '-q', '-b', 'main'], { cwd: root, timeout: 15_000 });
    fs.writeFileSync(path.join(root, 'IDEA.md'), newIdeaMd(name, req.pitch?.trim() || pitchFromDescription(req.description)), { flag: 'wx' });
    const brief = path.join(root, 'docs', 'brief');
    fs.mkdirSync(brief, { recursive: true });
    const copied = attachments.map((src, i) => {
      const file = `attachment-${i + 1}${path.extname(src).toLowerCase()}`;
      fs.copyFileSync(src, path.join(brief, file), fs.constants.COPYFILE_EXCL);
      return file;
    });
    const md = [`# ${name}`, '', req.description.trim(), ...(copied.length ? ['', '## Attachments', ...copied.map((f) => `- ![${f}](${f})`)] : []), ''].join('\n');
    fs.writeFileSync(path.join(brief, 'DESCRIPTION.md'), md, { flag: 'wx' });
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    if (err instanceof IdeaError) throw err;
    throw new IdeaError(500, `Could not create the idea: ${(err as Error).message}`);
  }
  updateStoredIdea(id, { createdAt: now }, now);
  return { id, root, name, description: req.description };
}
