/**
 * Uploads a message names reach the box. The Mac and phone composers store an attached image (or PDF / pasted text) at
 * `<dataDir>/uploads/<workspaceId>/<id>.<ext>` on **this server** and put that absolute path in the message (`uploads.ts`
 * `withAttachments`). A cloud Session's box can't see that path (EACCES / no such file), so a brief or a Message that says
 * "see screenshot /root/.shephrd/uploads/…" silently failed there.
 *
 * `shipUploads(provider, boxId, text)` finds those paths in a text, copies each file into the box over `provider.exec`
 * (base64 inside the stdin script, like `inboxWriteScript`), and returns the text with every path rewritten to its place
 * in the box (`BOX_UPLOADS_DIR/<workspaceId>/<file>`). Only files this server's upload route stored are shipped: the path
 * must match the strict name shape, resolve (realpath) to a regular file directly inside `<dataDir>/uploads/<ws>`, and
 * stay under `MAX_SHIPPED_BYTES`. A file that can't be shipped keeps its path in the text, with a line saying so, and
 * never fails the start or the Message. The script holds no credential and splices no box- or user-written text.
 *
 * Callers: `CloudBoxes.start` (the brief, before prework) and `promptBox` (every later Message into a box).
 */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { BOX_TMPDIR } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

/** Where shipped uploads live in the box: the box's persistent tmp, which every box shell already has. */
export const BOX_UPLOADS_DIR = `${BOX_TMPDIR}/shephrd-uploads`;
/** Per file. The bytes ride base64 inside one exec script, so this stays well under a typical exec limit. */
export const MAX_SHIPPED_BYTES = 8 * 1024 * 1024;
/** Per text. */
export const MAX_SHIPPED_TOTAL = 16 * 1024 * 1024;

const WS_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const FILE_RE = /^[0-9a-f]{16}\.(?:png|jpg|pdf|txt)$/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface UploadRef {
  /** The path as written in the text (this server's). */
  path: string;
  workspace: string;
  file: string;
}

/** Every upload path in `text` (deduplicated), by shape only: nothing is read here. */
export function uploadRefs(text: string, dataDir = config.dataDir): UploadRef[] {
  const re = new RegExp(`${escapeRe(path.join(dataDir, 'uploads'))}/([A-Za-z0-9_.-]{1,64})/([0-9a-f]{16}\\.(?:png|jpg|pdf|txt))`, 'g');
  const seen = new Map<string, UploadRef>();
  for (const m of text.matchAll(re)) {
    const [p, workspace, file] = [m[0], m[1]!, m[2]!];
    if (WS_RE.test(workspace) && !/^\.+$/.test(workspace) && FILE_RE.test(file)) seen.set(p, { path: p, workspace, file });
  }
  return [...seen.values()];
}

/** The path a shipped upload has in the box. */
export const boxUploadPath = (workspace: string, file: string, root = BOX_UPLOADS_DIR) => `${root}/${workspace}/${file}`;

/** Bash, on stdin: write one file into the box. `workspace` and `file` are pattern-checked, so the paths are literals. */
export function boxUploadScript(workspace: string, file: string, bytes: Buffer, root = BOX_UPLOADS_DIR): string {
  if (!WS_RE.test(workspace) || /^\.+$/.test(workspace) || !FILE_RE.test(file)) throw new Error('bad upload name');
  const dir = `${root}/${workspace}`;
  return `set -euo pipefail
mkdir -p '${dir}'
base64 -d > '${dir}/.${file}.tmp' <<'SHEPHRD_UPLOAD_EOF'
${bytes.toString('base64')}
SHEPHRD_UPLOAD_EOF
mv -f '${dir}/.${file}.tmp' '${dir}/${file}'
chmod 0600 '${dir}/${file}'
echo SHEPHRD_UPLOAD_OK
`;
}

/** The file's bytes when `ref` is a real upload of this server (strict dir, regular file, size cap), else a reason. */
function readUpload(ref: UploadRef, dataDir: string): { bytes: Buffer } | { skip: string } {
  try {
    const root = fs.realpathSync(path.join(dataDir, 'uploads', ref.workspace));
    const real = fs.realpathSync(ref.path);
    if (path.dirname(real) !== root || !fs.statSync(real).isFile()) return { skip: 'not a stored upload' };
    const size = fs.statSync(real).size;
    if (size > MAX_SHIPPED_BYTES) return { skip: `over ${MAX_SHIPPED_BYTES / 1024 / 1024} MB` };
    return { bytes: fs.readFileSync(real) };
  } catch {
    return { skip: 'file not found' };
  }
}

/** Copy the uploads `text` names into the box and return the text with their paths rewritten. Never throws. */
export async function shipUploads(provider: Pick<BoxProvider, 'exec'>, boxId: string, text: string, opts: { dataDir?: string; root?: string } = {}): Promise<string> {
  const dataDir = opts.dataDir ?? config.dataDir;
  const root = opts.root ?? BOX_UPLOADS_DIR;
  const refs = uploadRefs(text, dataDir);
  if (!refs.length) return text;
  let out = text;
  let total = 0;
  const missed: string[] = [];
  for (const ref of refs) {
    const got = readUpload(ref, dataDir);
    if ('skip' in got) {
      missed.push(`${ref.file} (${got.skip})`);
      continue;
    }
    if (total + got.bytes.length > MAX_SHIPPED_TOTAL) {
      missed.push(`${ref.file} (too much attached)`);
      continue;
    }
    try {
      const res = await provider.exec(boxId, boxUploadScript(ref.workspace, ref.file, got.bytes, root), { timeoutMs: 60_000 });
      if (res.code !== 0 || !res.stdout.includes('SHEPHRD_UPLOAD_OK')) throw new Error(redact((res.stderr || res.stdout).trim().split('\n').at(-1) ?? `exit ${res.code}`));
      total += got.bytes.length;
      out = out.split(ref.path).join(boxUploadPath(ref.workspace, ref.file, root));
    } catch (err) {
      missed.push(`${ref.file} (${redact((err as Error).message).slice(0, 120)})`);
    }
  }
  if (missed.length) {
    console.error(`[cloud] uploads not shipped to box=${boxId}: ${missed.join(', ')}`);
    out += `\n\n(Shephrd could not copy ${missed.length === 1 ? 'an attached file' : `${missed.length} attached files`} into this box: ${missed.join(', ')}. Ask the user to describe or re-send it.)`;
  }
  return out;
}
