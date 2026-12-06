import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * The file half of `request_secret` (requests.ts): which env files a secret may go into, and writing `NAME=value` into
 * one. Pure checks plus a little git; no state.
 *
 * - `resolveTarget`: the target, made absolute and real (its folder's symlinks resolved, and the file itself must not be
 *   a symlink), named like an env file (`.env`, `.env.local`, `prod.env`), never inside `.git`, and inside one of the
 *   allowed roots (Shephrd's data dir, a Workspace's checkout, a Session's worktree). Throws `SecretError(400|403)`.
 * - `checkGitSafe`: inside a git work tree, the file must be gitignored and not tracked, so a secret can't be committed.
 * - `upsertEnv`: replaces the `NAME=` line (dropping later duplicates) or appends one, keeps every other line, writes
 *   atomically through a temp file in the same folder, and leaves the file at mode 600.
 */

export class SecretError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const run = promisify(execFile);

/** An env var name as `request_secret` accepts it. */
export const NAME_RE = /^[A-Z][A-Z0-9_]*$/;
/** A value is at most this long (a JWT or a service-account blob on one line fits). */
export const MAX_VALUE = 16 * 1024;

/** `.env`, `.env.local`, `.env.production`, `prod.env`, `secrets.env`. */
const ENV_FILE_RE = /^(\.env(\.[A-Za-z0-9_-]+)*|[A-Za-z0-9_.-]+\.env)$/;

export function checkName(name: unknown): string {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.length > 128) {
    throw new SecretError(400, 'name must be an env var name: upper case letters, digits and _, starting with a letter (e.g. OPENAI_API_KEY)');
  }
  return name;
}

/** Folders a secret may never be written straight into, even when listed as a root (a Workspace opened on ~). */
function tooBroad(dir: string): boolean {
  return dir === path.parse(dir).root || dir === os.homedir() || dir === path.dirname(os.homedir());
}

/** The roots, real and absolute, minus missing and too-broad ones. */
export function realRoots(roots: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const r of roots) {
    if (!r || !path.isAbsolute(r)) continue;
    try {
      const real = fs.realpathSync(r);
      if (!tooBroad(real)) out.add(real);
    } catch {
      // gone
    }
  }
  return [...out];
}

const inside = (file: string, root: string) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * `target` (absolute, `~/…`, or relative to `base`; default `base/.env`) as the real path a secret may be written to.
 * Its folder must exist; the file need not.
 */
export function resolveTarget(target: unknown, base: string, roots: string[]): string {
  if (target != null && (typeof target !== 'string' || !target.trim())) throw new SecretError(400, 'target must be a file path');
  let t = typeof target === 'string' ? target.trim() : '.env';
  if (t.includes('\0')) throw new SecretError(400, 'target must be a file path');
  if (t === '~' || t.startsWith('~/')) t = path.join(os.homedir(), t.slice(1));
  const abs = path.resolve(base, t);
  const file = path.basename(abs);
  if (!ENV_FILE_RE.test(file)) throw new SecretError(400, `target must be an env file (.env, .env.local, name.env), not ${file}`);
  let dir: string;
  try {
    dir = fs.realpathSync(path.dirname(abs));
  } catch {
    throw new SecretError(400, `the folder of ${abs} does not exist`);
  }
  const real = path.join(dir, file);
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(real);
  } catch {
    // a new file
  }
  if (st && !st.isFile()) throw new SecretError(403, `${real} is not a regular file (a symlink or a folder): refusing to write a secret through it`);
  if (real.split(path.sep).includes('.git')) throw new SecretError(403, 'target must not be inside .git');
  if (!roots.some((r) => inside(real, r))) {
    throw new SecretError(403, `${real} is outside Shephrd's data dir and this Workspace's repos and worktrees: a secret can only go into an env file there`);
  }
  return real;
}

/**
 * Inside a git work tree, `file` must be ignored and untracked. Outside one (Shephrd's data dir) anything goes.
 * Throws `SecretError(400)` with what to do.
 */
export async function checkGitSafe(file: string): Promise<void> {
  const cwd = path.dirname(file);
  try {
    const { stdout } = await run('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 5000 });
    if (stdout.trim() !== 'true') return;
  } catch {
    return; // not a repo (or no git): nothing to commit it into
  }
  try {
    await run('git', ['ls-files', '--error-unmatch', '--', file], { cwd, timeout: 5000 });
    throw new SecretError(400, `${file} is tracked by git: a secret written there would be committed. Pick an untracked, gitignored env file (e.g. .env.local).`);
  } catch (err) {
    if (err instanceof SecretError) throw err;
    // not tracked: good
  }
  try {
    await run('git', ['check-ignore', '-q', '--no-index', '--', file], { cwd, timeout: 5000 });
  } catch {
    throw new SecretError(400, `${file} is not gitignored: add ${path.basename(file)} to .gitignore first, or pick an env file that is ignored.`);
  }
}

/** The value checked: one line, trimmed (a paste often brings a newline), not empty, not huge. */
export function checkValue(value: unknown): string {
  if (typeof value !== 'string') throw new SecretError(400, 'value is required');
  const v = value.trim();
  if (!v) throw new SecretError(400, 'value is empty');
  if (v.length > MAX_VALUE) throw new SecretError(400, `value is limited to ${MAX_VALUE} characters`);
  if (/[\r\n\0]/.test(v)) throw new SecretError(400, 'value must be a single line');
  return v;
}

/** `value` as it goes after `NAME=`: bare when safe, else single-quoted (literal everywhere), else double-quoted. */
export function formatValue(v: string): string {
  if (/^[A-Za-z0-9_\-./:+=@,~%^]+$/.test(v)) return v;
  if (!v.includes("'")) return `'${v}'`;
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')}"`;
}

/**
 * A text file's contents (a `.p8`, a `.pem`, a one-line JSON) as one env line's value: double-quoted with its newlines
 * written as `\n` (dotenv expands them). Refuses a backslash (it would not survive the round trip), a NUL or a huge file.
 */
export function formatFileText(text: string): string {
  const t = text.replace(/\r\n/g, '\n').trim();
  if (!t) throw new SecretError(400, 'the file is empty');
  if (t.length > MAX_VALUE) throw new SecretError(400, `the file is too long to put in an env var (${MAX_VALUE} characters): drop the env var and use the file's path`);
  if (/[\\\0]/.test(t)) throw new SecretError(400, 'the file has a backslash or NUL, so it cannot go into an env var: drop the env var and use the file path');
  return `"${t.replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`').replace(/\n/g, '\\n')}"`;
}

const lineFor = (name: string) => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);

/** Whether `file` already sets `name`. */
export function hasKey(file: string, name: string): boolean {
  try {
    const re = lineFor(name);
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).some((l) => re.test(l));
  } catch {
    return false;
  }
}

/** The file's text with `name` set to `value`: its first line replaced (later duplicates dropped), or one appended. */
export function upsertText(text: string, name: string, value: string, format: (v: string) => string = formatValue): string {
  const line = `${name}=${format(value)}`;
  const re = lineFor(name);
  const lines = text === '' ? [] : text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let done = false;
  const out: string[] = [];
  for (const l of lines) {
    if (!re.test(l)) out.push(l);
    else if (!done) {
      out.push(line);
      done = true;
    }
  }
  if (!done) out.push(line);
  return `${out.join('\n')}\n`;
}

/** The file's text with every `name` line dropped (other lines kept as they are). */
export function removeText(text: string, name: string): string {
  const re = lineFor(name);
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const out = lines.filter((l) => !re.test(l));
  return out.length ? `${out.join('\n')}\n` : '';
}

/** Replace `file` with `text`, atomically through a temp file in the same folder, mode 600. */
function writeAtomic(file: string, text: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  fs.chmodSync(file, 0o600);
}

/** Set `name=value` in `file` (created if missing), atomically, mode 600. */
export function upsertEnv(file: string, name: string, value: string, format?: (v: string) => string): void {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  writeAtomic(file, upsertText(text, name, value, format));
}

/** Drop `name` from `file`, atomically, mode 600. False when the file doesn't set it (nothing is written). */
export function removeEnv(file: string, name: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  const next = removeText(text, name);
  if (next === text) return false;
  writeAtomic(file, next);
  return true;
}
