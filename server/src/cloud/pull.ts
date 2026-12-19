/**
 * File pull: bytes that live in a cloud Session's box reach the core, over `provider.exec` stdout.
 *
 * Two kinds of script, both sent on stdin like every box script (`prework.ts`), with the path inside base64 so nothing
 * a box wrote is ever spliced into shell syntax:
 *
 * 1. **Manifest** (`manifestScript`): resolve the asked-for path in the box (relative to the box's cwd, `~/`, or
 *    absolute) with `realpath`, refuse it unless the real path is inside the box user's `$HOME` or `WORK_ROOT`, and list
 *    what would be sent with each file's size from `stat`. A folder lists its regular files only (no symlinks, no
 *    dotfiles, no `node_modules`, the same rules as a local artifact folder), at most `maxFiles + 1` so the core can
 *    refuse an oversize folder without the box sending any bytes.
 * 2. **Read** (`readScript`, `execRead`): a batch of `(file, offset, length)` slices, each base64'd on one line; a cut-off exec is retried once. Then **sums** (`hashManyScript`, `verifyFiles`): the box's sha256 of every file against what arrived. Every file is
 *    re-checked first (its realpath must equal the manifest's path, so a symlink swapped in after the manifest is
 *    refused). Slices are batched up to `CHUNK_BYTES` per exec, so stdout stays bounded however big the pull.
 *
 * Caps are enforced twice: from the manifest's sizes before any bytes are asked for, and on the bytes actually
 * received (a file that changed size between the two is refused). Everything the box prints is untrusted: names are
 * checked again here before they become paths on the Mac (`safeRel`), and error lines are length-capped.
 *
 * Callers: `calls.ts` `publish_artifact` (a page or folder, `PULL_ARTIFACT_MAX_BYTES` total) and `report_to_workspace`
 * `media` (one file per entry, `PULL_MEDIA_MAX_BYTES` each).
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { WORK_ROOT } from './prework.ts';
import type { BoxProvider } from './provider.ts';

/** Total bytes one `publish_artifact` may pull from a box. */
export const PULL_ARTIFACT_MAX_BYTES = 16 * 1024 * 1024;
/** Bytes one `report_to_workspace` media file may pull from a box. */
export const PULL_MEDIA_MAX_BYTES = 50 * 1024 * 1024;
/**
 * Raw bytes asked for per read exec (about 700 KB of base64 on stdout). Small on purpose: the exec transport
 * (`instabox exec --json`) can cut a long stdout short and flags it `truncated`, and a 2.6 MB plan-lens page as one
 * 3.5 MB line used to lose its `SHEPHRD_PULL_OK` tail. A cut chunk is retried once (`execRead`); the whole file is then
 * checked against a sha256 computed in the box (`hashManyScript`).
 */
export const CHUNK_BYTES = 512 * 1024;
const MAX_RAW_PATH = 1000;
const MAX_ERR = 300;

/**
 * Where a Session leaves its proof besides `$HOME` and the checkout: /tmp, the box's `$TMPDIR` (a cloud box sets
 * /data/tmp) and the persistent work dir. A screenshot in /tmp/proof is the common case; refusing it made the card's
 * image vanish.
 */
export const BOX_SCRATCH_ROOTS = ['/tmp', '/data/tmp', '/data/workspace'] as const;

/** The `case` patterns a real path in a box may match: the same roots the manifest allows, for the read and hash scripts. */
const ROOT_CASE = ['"$home"/*', '"$work"/*', ...BOX_SCRATCH_ROOTS.map((r) => `'${r}'/*`), '"${TMPDIR:-/tmp}"/*'].join('|');

export class PullError extends Error {}
/** A read the transport cut short (flagged `truncated`, or the OK marker is missing): worth one retry. */
class ShortRead extends PullError {}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const clip = (s: string) => (s.length > MAX_ERR ? `${s.slice(0, MAX_ERR)}…` : s);

/** A path as an agent wrote it: non-empty, bounded, no NUL or newline, no `..` segment. Throws `PullError`. */
export function checkRawPath(raw: unknown, what = 'path'): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new PullError(`${what}: required`);
  const p = raw.trim();
  if (p.length > MAX_RAW_PATH) throw new PullError(`${what}: longer than ${MAX_RAW_PATH} characters`);
  if (/[\0\n\r]/.test(p)) throw new PullError(`${what}: has a control character`);
  if (p.split('/').includes('..')) throw new PullError(`${clip(p)}: no ".." in a path from a cloud box`);
  return p;
}

/** The box cwd the plugin sent, when it is a plain absolute path; anything else is ignored (then `$HOME`). */
export function checkCwd(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > MAX_RAW_PATH) return null;
  if (/[\0\n\r]/.test(raw) || raw.split('/').includes('..')) return null;
  return raw;
}

/** A relative file name the box listed, safe to join under a fresh folder on the Mac; null when it isn't. */
export function safeRel(rel: string): string | null {
  if (!rel || rel.length > MAX_RAW_PATH || rel.startsWith('/') || /[\0\\\n\r]/.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.startsWith('.') || p === 'node_modules')) return null;
  return rel;
}

/**
 * The manifest script. Prints one of:
 * - `SHEPHRD_PULL_ERR <reason>` (missing, outside, not a file or folder)
 * - `SHEPHRD_PULL_FILE <size> <b64 real path>`
 * - `SHEPHRD_PULL_DIR <b64 real path>`, then `F <size> <b64 relative path>` per file (at most `maxFiles + 1`).
 */
export function manifestScript(rawPath: string, cwd: string | null, maxFiles: number): string {
  const raw = checkRawPath(rawPath);
  const limit = Math.max(1, Math.floor(maxFiles)) + 1;
  return `set -u
raw=$(printf %s '${b64(raw)}' | base64 -d)
cwd=$(printf %s '${b64(cwd ?? '')}' | base64 -d)
[ -n "$cwd" ] && [ -d "$cwd" ] || cwd="$HOME"
case "$raw" in
  /*) abs="$raw" ;;
  '~') abs="$HOME" ;;
  '~/'*) abs="$HOME/\${raw#'~/'}" ;;
  *) abs="$cwd/$raw" ;;
esac
real=$(realpath -e -- "$abs" 2>/dev/null) || { echo 'SHEPHRD_PULL_ERR no such file'; exit 0; }
home=$(realpath -e -- "$HOME" 2>/dev/null || printf %s "$HOME")
work=$(realpath -m -- '${WORK_ROOT}')
ok=''
for root in "$home" "$work"${BOX_SCRATCH_ROOTS.map((r) => ` '${r}'`).join('')} "\${TMPDIR:-/tmp}"; do
  root=$(realpath -m -- "$root")
  case "$real" in "$root"/*) ok=1 ;; esac
done
[ -n "$ok" ] || { echo 'SHEPHRD_PULL_ERR outside the box home and checkout'; exit 0; }
if [ -f "$real" ]; then
  printf 'SHEPHRD_PULL_FILE %s %s\\n' "$(stat -c %s -- "$real")" "$(printf %s "$real" | base64 -w0)"
elif [ -d "$real" ]; then
  printf 'SHEPHRD_PULL_DIR %s\\n' "$(printf %s "$real" | base64 -w0)"
  n=0
  while IFS= read -r -d '' f; do
    n=$((n + 1)); [ "$n" -gt ${limit} ] && break
    printf 'F %s %s\\n' "$(stat -c %s -- "$f")" "$(printf %s "\${f#"$real"/}" | base64 -w0)"
  done < <(find "$real" -mindepth 1 \\( -name '.*' -o -name node_modules \\) -prune -o -type f -print0)
else
  echo 'SHEPHRD_PULL_ERR not a file or folder'
fi
`;
}

export type Manifest =
  | { kind: 'file'; real: string; size: number }
  | { kind: 'dir'; real: string; files: { rel: string; size: number }[]; unsafe: number };

const SIZE_RE = /^\d{1,15}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Parse the manifest's stdout. Throws `PullError` with the box's reason, or on anything malformed. */
export function parseManifest(stdout: string): Manifest {
  const lines = stdout.split('\n').filter((l) => l !== '');
  const head = lines[0] ?? '';
  if (head.startsWith('SHEPHRD_PULL_ERR ')) throw new PullError(clip(head.slice('SHEPHRD_PULL_ERR '.length)));
  const decodePath = (s: string | undefined) => {
    if (!s || !B64_RE.test(s)) throw new PullError('the box sent a malformed file list');
    return unb64(s);
  };
  const f = /^SHEPHRD_PULL_FILE (\S+) (\S+)$/.exec(head);
  if (f) {
    if (!SIZE_RE.test(f[1]!)) throw new PullError('the box sent a malformed file list');
    return { kind: 'file', size: Number(f[1]), real: decodePath(f[2]) };
  }
  const d = /^SHEPHRD_PULL_DIR (\S+)$/.exec(head);
  if (!d) throw new PullError('the box did not answer the file pull');
  const files: { rel: string; size: number }[] = [];
  let unsafe = 0;
  for (const line of lines.slice(1)) {
    const m = /^F (\S+) (\S+)$/.exec(line);
    if (!m || !SIZE_RE.test(m[1]!)) throw new PullError('the box sent a malformed file list');
    const rel = safeRel(decodePath(m[2]));
    if (!rel) unsafe++;
    else files.push({ rel, size: Number(m[1]) });
  }
  return { kind: 'dir', real: decodePath(d[1]), files, unsafe };
}

export interface Slice {
  /** The real path in the box (from the manifest). */
  file: string;
  offset: number;
  length: number;
}

/**
 * The read script for a batch of slices. Prints one line per slice, in order: the slice's bytes in base64, or
 * `SHEPHRD_PULL_ERR` when the file is no longer the regular, symlink-free file the manifest named. Then
 * `SHEPHRD_PULL_OK`.
 */
export function readScript(slices: Slice[]): string {
  const lines = ['set -u', `home=$(realpath -e -- "$HOME" 2>/dev/null || printf %s "$HOME")`, `work=$(realpath -m -- '${WORK_ROOT}')`];
  lines.push('rd() {', '  f=$(printf %s "$1" | base64 -d)', '  r=$(realpath -e -- "$f" 2>/dev/null) || { echo SHEPHRD_PULL_ERR; return; }');
  lines.push('  [ "$r" = "$f" ] && [ -f "$r" ] && [ ! -L "$f" ] || { echo SHEPHRD_PULL_ERR; return; }');
  lines.push(`  case "$r" in ${ROOT_CASE}) ;; *) echo SHEPHRD_PULL_ERR; return ;; esac`);
  lines.push('  tail -c +$(( $2 + 1 )) -- "$r" | head -c "$3" | base64 -w0 | tr -d "\\n"; echo', '}');
  for (const s of slices) {
    const off = Math.max(0, Math.floor(s.offset));
    const len = Math.max(0, Math.floor(s.length));
    lines.push(`rd '${b64(s.file)}' ${off} ${len}`);
  }
  lines.push('echo SHEPHRD_PULL_OK');
  return `${lines.join('\n')}\n`;
}

/** Parse a read script's stdout into one buffer per slice. Throws `PullError` on a refused file or a short answer. */
export function parseRead(stdout: string, slices: Slice[]): Buffer[] {
  const lines = stdout.split('\n');
  const ok = lines.indexOf('SHEPHRD_PULL_OK');
  if (ok !== slices.length) {
    const want = slices.reduce((n, s) => n + s.length, 0);
    throw new ShortRead(`the box answered the file read incompletely (got ${stdout.length} base64 characters, ${Math.min(Math.max(ok, 0), slices.length)} of ${slices.length} slices, for ${want} bytes asked)`);
  }
  return slices.map((s, i) => {
    const line = lines[i]!;
    if (line === 'SHEPHRD_PULL_ERR') throw new PullError(`${clip(s.file)} changed or became unreadable in the box during the pull`);
    if (!B64_RE.test(line)) throw new PullError('the box sent malformed file bytes');
    const buf = Buffer.from(line, 'base64');
    if (buf.length !== s.length) throw new PullError(`${clip(s.file)} changed size in the box during the pull`);
    return buf;
  });
}

/**
 * One read exec for a batch of slices. An exec the transport cut short (`truncated`, or the OK marker missing) is
 * asked again once; a second cut is an error that says so.
 */
export async function execRead(provider: BoxProvider, boxId: string, slices: Slice[], where = describeSlices(slices)): Promise<Buffer[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      const out = await provider.exec(boxId, readScript(slices), { timeoutMs: 120_000 });
      if (out.truncated) throw new ShortRead(`the box's exec output was cut off after ${out.stdout.length} characters`);
      if (out.code !== 0) throw new PullError(`the box couldn't read the files (exit ${out.code})`);
      return parseRead(out.stdout, slices);
    } catch (err) {
      if (!(err instanceof ShortRead)) throw err;
      if (attempt >= 1) throw new PullError(`${where} was cut off twice: ${err.message}`);
    }
  }
}

/** "<file> at byte N": where a batch of slices starts, for an error. */
const describeSlices = (slices: Slice[]) => `${clip(slices[0]!.file)} at byte ${slices[0]!.offset}`;

/**
 * Read whole files (manifest sizes) in exec batches of at most `chunk` raw bytes. Each file is filled in place in one
 * buffer of its manifest size, so memory is the files plus one batch, never the parts and a copy of them.
 */
export async function readFiles(provider: BoxProvider, boxId: string, files: { file: string; size: number }[], chunk = CHUNK_BYTES): Promise<Buffer[]> {
  const out = files.map((f) => Buffer.alloc(f.size));
  const chunks = Math.max(1, Math.ceil(files.reduce((n, f) => n + f.size, 0) / chunk));
  let done = 0;
  let batch: { slice: Slice; idx: number }[] = [];
  let batchBytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const slices = batch.map((b) => b.slice);
    const got = await execRead(provider, boxId, slices, `chunk ${Math.min(++done, chunks)}/${chunks} of ${describeSlices(slices)}`);
    got.forEach((buf, i) => buf.copy(out[batch[i]!.idx]!, batch[i]!.slice.offset));
    batch = [];
    batchBytes = 0;
  };
  for (const [idx, f] of files.entries()) {
    // An empty file still gets a slice, so its emptiness is checked like any other.
    let offset = 0;
    do {
      const length = Math.min(f.size - offset, chunk - batchBytes);
      batch.push({ slice: { file: f.file, offset, length }, idx });
      batchBytes += length;
      offset += length;
      if (batchBytes >= chunk) await flush();
    } while (offset < f.size);
  }
  await flush();
  return out;
}

/**
 * The sums script: for each file (base64 path), the same re-check as a read, then one line `S <sha256> <size>` or
 * `SHEPHRD_PULL_ERR`, then `SHEPHRD_PULL_SUMS_OK`. The digest is computed in the box, over the whole file.
 */
export function hashManyScript(files: string[]): string {
  const lines = ['set -u', `home=$(realpath -e -- "$HOME" 2>/dev/null || printf %s "$HOME")`, `work=$(realpath -m -- '${WORK_ROOT}')`];
  lines.push('sm() {', '  f=$(printf %s "$1" | base64 -d)', '  r=$(realpath -e -- "$f" 2>/dev/null) || { echo SHEPHRD_PULL_ERR; return; }');
  lines.push('  [ "$r" = "$f" ] && [ -f "$r" ] && [ ! -L "$f" ] || { echo SHEPHRD_PULL_ERR; return; }');
  lines.push(`  case "$r" in ${ROOT_CASE}) ;; *) echo SHEPHRD_PULL_ERR; return ;; esac`);
  lines.push(`  printf 'S %s %s\\n' "$(sha256sum -- "$r" | cut -d' ' -f1)" "$(stat -c %s -- "$r")"`, '}');
  for (const f of files) lines.push(`sm '${b64(f)}'`);
  lines.push('echo SHEPHRD_PULL_SUMS_OK');
  return `${lines.join('\n')}\n`;
}

/** Check pulled bytes against the box's own sha256 of each file. Throws `PullError` naming the first file that differs. */
export async function verifyFiles(provider: BoxProvider, boxId: string, files: { file: string; bytes: Buffer }[]): Promise<void> {
  if (!files.length) return;
  const out = await provider.exec(boxId, hashManyScript(files.map((f) => f.file)), { timeoutMs: 120_000 });
  if (out.truncated || out.code !== 0) throw new PullError(`the box couldn't checksum the files (exit ${out.code}${out.truncated ? ', output cut off' : ''})`);
  const lines = out.stdout.split('\n');
  if (lines.indexOf('SHEPHRD_PULL_SUMS_OK') !== files.length) throw new PullError('the box answered the checksum incompletely');
  files.forEach((f, i) => {
    const m = /^S ([0-9a-f]{64}) (\d{1,15})$/.exec(lines[i]!);
    if (!m) throw new PullError(`${clip(f.file)} changed or became unreadable in the box during the pull`);
    const sha = createHash('sha256').update(f.bytes).digest('hex');
    if (sha !== m[1] || f.bytes.length !== Number(m[2])) {
      throw new PullError(`${clip(f.file)}: checksum mismatch after the pull (got ${f.bytes.length} bytes, sha256 ${sha.slice(0, 12)}…; the box has ${m[2]} bytes, sha256 ${m[1]!.slice(0, 12)}…)`);
    }
  });
}

export type Pulled =
  | { kind: 'file'; name: string; bytes: Buffer }
  | { kind: 'dir'; name: string; files: { rel: string; bytes: Buffer }[]; skippedUnsafe: number };

export interface PullOptions {
  /** The box cwd relative paths resolve against (default `$HOME`). */
  cwd?: string | null;
  /** Total bytes allowed (a folder's files summed). */
  maxBytes: number;
  /** Files allowed in a folder; 0 refuses folders. */
  maxFiles: number;
  /** Refuses a file whose real path doesn't pass (media types, say), before any bytes are read. Returns the reason. */
  checkFile?: (real: string) => string | null;
  chunk?: number;
}

/** A size an agent can act on: exact megabytes when whole, else one decimal with the byte count, so 10 MiB + 1 never reads as the limit. */
const mb = (n: number) => (n < 1024 ? `${n} B` : n % 1048576 === 0 ? `${n / 1048576} MB` : `${n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1024).toFixed(1) + ' KB'} (${n} bytes)`);
const base = (p: string) => p.split('/').filter(Boolean).pop() ?? 'file';

/** Pull one file or folder from a box. Throws `PullError` with a reason an agent can act on. */
export async function pullPath(provider: BoxProvider, boxId: string, rawPath: string, opts: PullOptions): Promise<Pulled> {
  const raw = checkRawPath(rawPath);
  const out = await provider.exec(boxId, manifestScript(raw, opts.cwd ?? null, opts.maxFiles), { timeoutMs: 60_000 });
  if (out.code !== 0) throw new PullError(`${clip(raw)}: the box couldn't list it (exit ${out.code})`);
  let m: Manifest;
  try {
    m = parseManifest(out.stdout);
  } catch (err) {
    throw new PullError(`${clip(raw)}: ${(err as Error).message}`);
  }
  if (m.kind === 'file') {
    const why = opts.checkFile?.(m.real);
    if (why) throw new PullError(`${clip(raw)}: ${why}`);
    if (m.size > opts.maxBytes) throw new PullError(`${clip(raw)}: ${mb(m.size)}, over the ${mb(opts.maxBytes)} a cloud Session can send`);
    const [bytes] = await readFiles(provider, boxId, [{ file: m.real, size: m.size }], opts.chunk);
    await verifyFiles(provider, boxId, [{ file: m.real, bytes: bytes! }]);
    return { kind: 'file', name: base(m.real), bytes: bytes! };
  }
  if (!opts.maxFiles) throw new PullError(`${clip(raw)}: a folder; give a file`);
  if (m.files.length > opts.maxFiles) throw new PullError(`${clip(raw)}: more than ${opts.maxFiles} files`);
  const total = m.files.reduce((n, f) => n + f.size, 0);
  if (total > opts.maxBytes) throw new PullError(`${clip(raw)}: ${mb(total)}, over the ${mb(opts.maxBytes)} a cloud Session can send`);
  const bytes = await readFiles(provider, boxId, m.files.map((f) => ({ file: `${m.real}/${f.rel}`, size: f.size })), opts.chunk);
  await verifyFiles(provider, boxId, m.files.map((f, i) => ({ file: `${m.real}/${f.rel}`, bytes: bytes[i]! })));
  return { kind: 'dir', name: base(m.real), files: m.files.map((f, i) => ({ rel: f.rel, bytes: bytes[i]! })), skippedUnsafe: m.unsafe };
}

/**
 * Where pulled artifact pages are staged on the Mac before the artifacts route copies them into the store:
 * `<dataDir>/cloud/pull/<random>/`, removed right after. `artifacts/routes.ts` `publishRoots` adds it for a cloud
 * Session's mirror pane only, so a local pane can't publish from it.
 */
export const cloudPullDir = (dataDir: string) => path.join(dataDir, 'cloud', 'pull');

/**
 * The hash script for `upload_artifact`: re-checks the file like a read does (its realpath equals the manifest's, a
 * regular file, no symlink, inside the allowed roots), then prints `SHEPHRD_PULL_SHA <sha256> <size>` or
 * `SHEPHRD_PULL_ERR`.
 */
export function hashScript(file: string): string {
  return `set -u
home=$(realpath -e -- "$HOME" 2>/dev/null || printf %s "$HOME")
work=$(realpath -m -- '${WORK_ROOT}')
f=$(printf %s '${b64(file)}' | base64 -d)
r=$(realpath -e -- "$f" 2>/dev/null) || { echo SHEPHRD_PULL_ERR; exit 0; }
[ "$r" = "$f" ] && [ -f "$r" ] && [ ! -L "$f" ] || { echo SHEPHRD_PULL_ERR; exit 0; }
case "$r" in ${ROOT_CASE}) ;; *) echo SHEPHRD_PULL_ERR; exit 0 ;; esac
printf 'SHEPHRD_PULL_SHA %s %s\n' "$(sha256sum -- "$r" | cut -d' ' -f1)" "$(stat -c %s -- "$r")"
`;
}

/** Parse the hash script's stdout. Throws `PullError` on a refusal or anything malformed. */
export function parseHash(stdout: string): { sha256: string; size: number } {
  const m = /^SHEPHRD_PULL_SHA ([0-9a-f]{64}) (\d{1,15})$/m.exec(stdout);
  if (!m) throw new PullError('the file changed or became unreadable in the box before it could be hashed');
  return { sha256: m[1]!, size: Number(m[2]) };
}

/** One slice of a file as raw bytes, through the read script. Throws `PullError` like `readFiles`. */
export async function readSlice(provider: BoxProvider, boxId: string, file: string, offset: number, length: number): Promise<Buffer> {
  return (await execRead(provider, boxId, [{ file, offset, length }]))[0]!;
}
