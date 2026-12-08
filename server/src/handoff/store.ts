/**
 * File hand-off: a Session's file (a release zip built in its box) reaches the server and stays there after the Session
 * and its box are gone. Files live in `<dataDir>/artifacts/<requestId>/`:
 *
 * - `<id>.json`: the record (`Upload`), written on every change. `id` is `up-<hex>`.
 * - `<id>.part`: the bytes received so far of an open upload (appended at exactly `received`, so a chunk is never half
 *   applied from the caller's point of view and a retry resumes at `received`).
 * - `<id>/<name>`: the finished file, moved there once its sha256 matches the one declared at `open`.
 *
 * An upload is **in flight** while it is open and either a streaming handler holds a lease on it (`lease`) or a chunk
 * arrived within `STALE_MS`. `closeSession` and `CloudBoxes.close` refuse while one is (`inFlightFor`), so a Session
 * is never closed, and its box never deleted, under its own upload. A stalled upload stops counting after `STALE_MS`
 * so a crashed uploader can't keep a Session open forever.
 *
 * Retention: `sweepUploads` deletes everything older than `RETENTION_MS` (14 days) and open parts untouched for a day.
 * The folder name `<requestId>` shares `artifacts/` with the HTML artifact store (`<workspaceId>/`); this module only
 * ever touches `up-*` entries.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
export const RETENTION_MS = 14 * 24 * 3600_000;
export const OPEN_RETENTION_MS = 24 * 3600_000;
export const STALE_MS = 2 * 60_000;
/** Raw bytes per chunk, for the HTTP route and the box pull alike. */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

export const UPLOAD_ID_RE = /^up-[0-9a-f]{16}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const REQUEST_DIR_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class UploadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Upload {
  id: string;
  requestId: string;
  workspaceId: string;
  orchestratorId: string;
  paneId: string;
  name: string;
  size: number;
  sha256: string;
  purpose: string;
  /** Resumes find an open upload by this (the same file from the same Session). */
  key: string;
  state: 'open' | 'done';
  received: number;
  createdAt: number;
  updatedAt: number;
}

export interface Stored {
  id: string;
  path: string;
  sha256: string;
  size: number;
}

const root = () => path.join(config.dataDir, 'artifacts');
const safeDir = (requestId: string) => (REQUEST_DIR_RE.test(requestId) ? requestId : 'adhoc');
const dirOf = (u: Pick<Upload, 'requestId'>) => path.join(root(), safeDir(u.requestId));
const recordPath = (u: Pick<Upload, 'requestId' | 'id'>) => path.join(dirOf(u), `${u.id}.json`);
const partPath = (u: Pick<Upload, 'requestId' | 'id'>) => path.join(dirOf(u), `${u.id}.part`);
export const finalPath = (u: Pick<Upload, 'requestId' | 'id' | 'name'>) => path.join(dirOf(u), u.id, u.name);

/** A file name as it will be stored and, for a release, named as the asset: one path segment, no control characters. */
export function safeName(raw: unknown): string {
  const base = typeof raw === 'string' ? (raw.split('/').filter(Boolean).pop() ?? '') : '';
  const name = base.replace(/[\0-\x1f\\]/g, '_').slice(0, 200);
  if (!name || name === '.' || name === '..' || name.startsWith('-')) throw new UploadError(400, 'name: not a usable file name');
  return name;
}

const now = () => Date.now();
const live = new Map<string, { leases: number; touchedAt: number; boxId: string | null }>();

function writeRecord(u: Upload) {
  fs.mkdirSync(dirOf(u), { recursive: true });
  const tmp = `${recordPath(u)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(u));
  fs.renameSync(tmp, recordPath(u));
}

/** The record for an id, from any request folder; null when there is none. */
export function findUpload(id: string): Upload | null {
  if (!UPLOAD_ID_RE.test(id)) return null;
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root());
  } catch {
    return null;
  }
  for (const d of dirs) {
    try {
      return JSON.parse(fs.readFileSync(path.join(root(), d, `${id}.json`), 'utf8')) as Upload;
    } catch {}
  }
  return null;
}

export interface OpenInput {
  requestId: string;
  workspaceId: string;
  orchestratorId: string;
  paneId: string;
  name: unknown;
  size: unknown;
  sha256: unknown;
  purpose?: unknown;
}

/** Start an upload, or pick up the open one for the same file from the same Session (resume), or return the finished one. */
export function openUpload(i: OpenInput): Upload {
  const name = safeName(i.name);
  const size = i.size;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) throw new UploadError(400, 'size: a whole number of bytes');
  if (size > MAX_UPLOAD_BYTES) throw new UploadError(413, `${name}: ${Math.round(size / 1048576)} MB, over the ${MAX_UPLOAD_BYTES / 1048576} MB an upload may be`);
  if (typeof i.sha256 !== 'string' || !SHA_RE.test(i.sha256)) throw new UploadError(400, 'sha256: 64 lowercase hex characters');
  const key = `${i.orchestratorId}:${name}:${size}:${i.sha256}`;
  const dir = path.join(root(), safeDir(i.requestId));
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith('up-') || !f.endsWith('.json')) continue;
      const u = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Upload;
      if (u.key === key) {
        if (u.state === 'open') u.received = partSize(u);
        return u;
      }
    }
  } catch {}
  const t = now();
  const u: Upload = {
    id: `up-${randomBytes(8).toString('hex')}`,
    requestId: safeDir(i.requestId),
    workspaceId: i.workspaceId,
    orchestratorId: i.orchestratorId,
    paneId: i.paneId,
    name,
    size,
    sha256: i.sha256,
    purpose: typeof i.purpose === 'string' ? i.purpose.slice(0, 200) : '',
    key,
    state: 'open',
    received: 0,
    createdAt: t,
    updatedAt: t,
  };
  writeRecord(u);
  fs.writeFileSync(partPath(u), '');
  return u;
}

function partSize(u: Upload): number {
  try {
    return fs.statSync(partPath(u)).size;
  } catch {
    return 0;
  }
}

/** The state of an open upload as it is on disk now. */
export function statusOf(id: string): Upload | null {
  const u = findUpload(id);
  if (u?.state === 'open') u.received = partSize(u);
  return u;
}

/** Append `bytes` at `offset`, which must be exactly what is received so far (else 409 with `received`, to resume from). */
export function appendChunk(id: string, offset: number, bytes: Buffer): Upload {
  const u = statusOf(id);
  if (!u) throw new UploadError(404, `no upload ${id}`);
  if (u.state !== 'open') throw new UploadError(409, `${id} is already complete`);
  if (offset !== u.received) throw Object.assign(new UploadError(409, `offset ${offset} but ${u.received} bytes are received: resume from ${u.received}`), { received: u.received });
  if (u.received + bytes.length > u.size) throw new UploadError(413, `more bytes than the declared ${u.size}`);
  fs.appendFileSync(partPath(u), bytes);
  u.received += bytes.length;
  u.updatedAt = now();
  const l = live.get(id) ?? { leases: 0, touchedAt: 0, boxId: null };
  l.touchedAt = u.updatedAt;
  live.set(id, l);
  return u;
}

function sha256File(file: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/** Check the sha256 and size of the received bytes against what was declared, then file it. A mismatch deletes the upload. */
export function completeUpload(id: string): Stored {
  const u = statusOf(id);
  if (!u) throw new UploadError(404, `no upload ${id}`);
  if (u.state === 'done') return { id, path: finalPath(u), sha256: u.sha256, size: u.size };
  if (u.received !== u.size) throw new UploadError(409, `${u.received} of ${u.size} bytes received: keep sending from ${u.received}`);
  const got = sha256File(partPath(u));
  if (got !== u.sha256) {
    discardUpload(u);
    throw new UploadError(422, `sha256 mismatch: the file arrived as ${got} but ${u.sha256} was declared; nothing was kept. Upload it again.`);
  }
  const to = finalPath(u);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(partPath(u), to);
  u.state = 'done';
  u.updatedAt = now();
  writeRecord(u);
  return { id, path: to, sha256: u.sha256, size: u.size };
}

export function discardUpload(u: Upload) {
  fs.rmSync(partPath(u), { force: true });
  fs.rmSync(recordPath(u), { force: true });
  fs.rmSync(path.join(dirOf(u), u.id), { recursive: true, force: true });
  live.delete(u.id);
}

/** Mark an upload as being streamed right now (the box pull holds this for its whole run). Returns the release function. */
export function leaseUpload(id: string, boxId: string | null): () => void {
  const l = live.get(id) ?? { leases: 0, touchedAt: 0, boxId: null };
  l.leases++;
  l.touchedAt = now();
  l.boxId = boxId ?? l.boxId;
  live.set(id, l);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    l.leases--;
    l.touchedAt = now();
  };
}

/** Uploads in flight that belong to this Session (by orchestrator id) or this box. Closing either must wait for them. */
export function inFlightFor(who: { orchestratorId?: string | null; boxId?: string | null }): string[] {
  const t = now();
  const out: string[] = [];
  for (const [id, l] of live) {
    if (!(l.leases > 0 || t - l.touchedAt < STALE_MS)) continue;
    const u = findUpload(id);
    if (!u || u.state !== 'open') continue;
    if ((who.orchestratorId && u.orchestratorId === who.orchestratorId) || (who.boxId && l.boxId === who.boxId)) out.push(id);
  }
  return out;
}

export const inFlightNote = (ids: string[]) => `it is uploading ${ids.length === 1 ? 'a file' : `${ids.length} files`} to Shephrd (${ids.join(', ')}); closing waits until the upload finishes`;

/** Retention: finished uploads after `RETENTION_MS`, open ones untouched for `OPEN_RETENTION_MS`. Returns how many went. */
export function sweepUploads(at = now()): number {
  let removed = 0;
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root());
  } catch {
    return 0;
  }
  for (const d of dirs) {
    const dir = path.join(root(), d);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.startsWith('up-') && f.endsWith('.json'));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const u = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Upload;
        const age = at - (u.state === 'done' ? u.createdAt : u.updatedAt);
        if (age > (u.state === 'done' ? RETENTION_MS : OPEN_RETENTION_MS)) {
          discardUpload(u);
          removed++;
        }
      } catch {}
    }
    // Only a folder of ours (a request id) that this sweep emptied goes; a workspace's artifact folder never matches.
    if (/^(req_|adhoc$)/.test(d)) {
      try {
        if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
      } catch {}
    }
  }
  return removed;
}
