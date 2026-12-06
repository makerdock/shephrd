import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import express, { type Request, type Response } from 'express';
import type { LanDevice, UploadedImage } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { RateLimiter } from '../lan/pairing.ts';
import { mediaUrl } from '../media/media.ts';

/**
 * Images attached to a chat message (the phone's composer, and drag-and-drop on the Mac). `POST
 * /workspaces/:id/uploads` takes the raw bytes with their `Content-Type` and stores a cleaned copy at
 * `<dataDir>/uploads/<workspaceId>/<id>.<png|jpg>`, so `/api/media` serves it (it is under the data dir) and Claude
 * Code can read it from that path. A message then names it (`attachments` on `/workspaces/:id/agent/messages`):
 * `withAttachments` puts the absolute paths on their own lines after the text, which is how a dragged-in image reaches
 * Claude Code, and how the chats' `ChatMediaParser` finds a bare path to draw inline.
 *
 * On the bytes, in order: the type must be png / jpeg / heic / webp both by header and by magic number; at most
 * `MAX_UPLOAD_BYTES`; HEIC becomes JPEG and WebP becomes PNG (`sips`, macOS); then metadata goes: JPEG APP1 (Exif, XMP)
 * and APP13 (IPTC) segments, and PNG text, time and eXIf chunks. Location lives there, so it never reaches the disk. A
 * JPEG's Exif orientation survives as a one-tag Exif block, so a phone photo isn't drawn sideways.
 *
 * A Workspace upload may also be an `application/pdf` (`%PDF-` magic, stored byte for byte as `<id>.pdf`, 0600, for the agent
 * to read by its path; the Mac composer's file chips), or `text/plain` (the Mac composer's large pastes, PasteOffload.swift): valid UTF-8, stored
 * byte for byte as `<id>.txt` (0600), for the agent to read by its path. Nothing in it is redacted, as nothing in the
 * typed text an agent gets is; `/api/media` serves no `.txt`, and `attachments` still names images only. Idea uploads
 * (ideas/routes.ts) take images only: they use `declaredType`.
 *
 * It is on the phone's LAN allowlist (lan/app.ts) as a write, so it stays narrow: images and text only, size- and type-checked,
 * `UPLOADS_PER_MINUTE` per caller, into a folder the server picks. Nothing here touches `http/guard.ts`.
 */

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
/** At most this many images on one message (the phone's picker allows the same). */
export const MAX_ATTACHMENTS = 5;
/** Per caller (a paired phone's device id, or the Mac) per minute. */
export const UPLOADS_PER_MINUTE = 30;

export const UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/heic', 'image/webp'] as const;
type UploadType = (typeof UPLOAD_TYPES)[number];
/** What a Workspace upload takes: an image, or a text paste. */
export const WORKSPACE_UPLOAD_TYPES = [...UPLOAD_TYPES, 'text/plain', 'application/pdf'] as const;

export class UploadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const exec = promisify(execFile);

/** The type a header names (`image/heif` and `image/jpg` count), or null. */
export function declaredType(header: string | undefined): UploadType | null {
  const t = (header ?? '').split(';')[0]!.trim().toLowerCase();
  if (t === 'image/jpg') return 'image/jpeg';
  if (t === 'image/heif') return 'image/heic';
  return (UPLOAD_TYPES as readonly string[]).includes(t) ? (t as UploadType) : null;
}

/** The type a Workspace upload's header names: an image type, or `text/plain` (UTF-8 when it says a charset), or null. */
export function declaredWorkspaceType(header: string | undefined): UploadType | 'text/plain' | 'application/pdf' | null {
  const [type, ...params] = (header ?? '').split(';').map((s) => s.trim().toLowerCase());
  if (type === 'application/pdf') return 'application/pdf';
  if (type !== 'text/plain') return declaredType(header);
  const charset = params.find((p) => p.startsWith('charset='))?.slice('charset='.length).replace(/"/g, '');
  return !charset || charset === 'utf-8' || charset === 'utf8' || charset === 'us-ascii' ? 'text/plain' : null;
}

/** What the bytes are, by their magic number. */
export function sniff(b: Buffer): UploadType | null {
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    if (['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1', 'heif'].includes(brand)) return 'image/heic';
  }
  return null;
}

// ---- JPEG -------------------------------------------------------------------------------------

/** The Exif orientation (1–8) in an APP1 payload, or null. */
function exifOrientation(app1: Buffer): number | null {
  if (app1.length < 14 || app1.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
  const t = app1.subarray(6);
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (o: number) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o: number) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  try {
    const ifd = u32(4);
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (u16(e) === 0x0112) {
        const v = u16(e + 8);
        return v >= 1 && v <= 8 ? v : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/** An APP1 segment holding only an orientation tag (big-endian TIFF, one IFD entry). */
function orientationSegment(v: number): Buffer {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write('MM', 0, 'latin1');
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x0112, 10); // Orientation
  tiff.writeUInt16BE(3, 12); // SHORT
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt16BE(v, 18);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

/**
 * A JPEG without its APP1 (Exif, XMP) and APP13 (IPTC) segments; everything from the first scan on is copied as is.
 * The orientation, if not 1, is put back alone. Also its pixel size, from the frame header.
 */
export function stripJpeg(b: Buffer): { bytes: Buffer; width: number | null; height: number | null } {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new UploadError(400, 'not a JPEG');
  const keep: Buffer[] = [b.subarray(0, 2)];
  let orientation: number | null = null;
  let width: number | null = null;
  let height: number | null = null;
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) throw new UploadError(400, 'a damaged JPEG');
    const marker = b[i + 1]!;
    if (marker === 0xff) {
      i += 1; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) {
      keep.push(b.subarray(i)); // the scan and everything after it
      i = b.length;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      keep.push(b.subarray(i, i + 2));
      i += 2;
      continue;
    }
    if (i + 4 > b.length) throw new UploadError(400, 'a damaged JPEG');
    const len = b.readUInt16BE(i + 2);
    const end = i + 2 + len;
    if (len < 2 || end > b.length) throw new UploadError(400, 'a damaged JPEG');
    const payload = b.subarray(i + 4, end);
    if (marker === 0xe1) {
      orientation ??= exifOrientation(payload);
    } else if (marker === 0xed) {
      // APP13: Photoshop / IPTC, which can hold a location too.
    } else {
      // SOF0–SOF15 except DHT (c4), JPG (c8) and DAC (cc): the frame header has the size.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && payload.length >= 5) {
        height = payload.readUInt16BE(1);
        width = payload.readUInt16BE(3);
      }
      keep.push(b.subarray(i, end));
    }
    i = end;
  }
  // After a JFIF APP0 when there is one (it must come first), else right after SOI.
  if (orientation && orientation !== 1) keep.splice(keep[1]?.[1] === 0xe0 ? 2 : 1, 0, orientationSegment(orientation));
  return { bytes: Buffer.concat(keep), width, height };
}

// ---- PNG --------------------------------------------------------------------------------------

const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt', 'tIME']);

/** A PNG without its text, time and Exif chunks. Also its pixel size, from IHDR. */
export function stripPng(b: Buffer): { bytes: Buffer; width: number | null; height: number | null } {
  if (sniff(b) !== 'image/png') throw new UploadError(400, 'not a PNG');
  const keep: Buffer[] = [b.subarray(0, 8)];
  let width: number | null = null;
  let height: number | null = null;
  let i = 8;
  let ended = false;
  while (i + 12 <= b.length) {
    const len = b.readUInt32BE(i);
    const type = b.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > b.length) throw new UploadError(400, 'a damaged PNG');
    if (type === 'IHDR' && len >= 8) {
      width = b.readUInt32BE(i + 8);
      height = b.readUInt32BE(i + 12);
    }
    if (!PNG_DROP.has(type)) keep.push(b.subarray(i, end));
    i = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended || width == null) throw new UploadError(400, 'a damaged PNG');
  return { bytes: Buffer.concat(keep), width, height };
}

// ---- Conversion -------------------------------------------------------------------------------

/** HEIC → JPEG, WebP → PNG, with macOS `sips` (ImageIO). */
async function convert(b: Buffer, from: 'image/heic' | 'image/webp'): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-upload-'));
  try {
    const src = path.join(dir, from === 'image/heic' ? 'in.heic' : 'in.webp');
    const out = path.join(dir, from === 'image/heic' ? 'out.jpg' : 'out.png');
    fs.writeFileSync(src, b);
    const format = from === 'image/heic' ? 'jpeg' : 'png';
    try {
      await exec('/usr/bin/sips', ['-s', 'format', format, ...(format === 'jpeg' ? ['-s', 'formatOptions', '85'] : []), src, '--out', out], { timeout: 30_000 });
    } catch {
      throw new UploadError(415, `could not convert that ${from === 'image/heic' ? 'HEIC' : 'WebP'} image`);
    }
    if (!fs.existsSync(out)) throw new UploadError(415, 'could not convert that image');
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The bytes as they are stored: a PNG or JPEG without metadata. */
export async function cleanImage(raw: Buffer, declared: UploadType): Promise<{ bytes: Buffer; ext: 'png' | 'jpg'; type: 'image/png' | 'image/jpeg'; width: number | null; height: number | null }> {
  const actual = sniff(raw);
  if (!actual) throw new UploadError(415, 'not a PNG, JPEG, HEIC or WebP image');
  if (actual !== declared) throw new UploadError(415, `the bytes are ${actual}, not ${declared}`);
  let b = raw;
  let kind: 'image/png' | 'image/jpeg';
  if (actual === 'image/heic') {
    b = await convert(raw, actual);
    kind = 'image/jpeg';
  } else if (actual === 'image/webp') {
    b = await convert(raw, actual);
    kind = 'image/png';
  } else kind = actual;
  const out = kind === 'image/png' ? stripPng(b) : stripJpeg(b);
  return { ...out, type: kind, ext: kind === 'image/png' ? 'png' : 'jpg' };
}

// ---- Storage ----------------------------------------------------------------------------------

/** `<dataDir>/uploads/<workspaceId>`; the id is reduced to safe characters (Workspace ids already are). */
export function uploadDir(workspaceId: string, dataDir = config.dataDir): string {
  const safe = workspaceId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_';
  return path.join(dataDir, 'uploads', safe);
}

/** Cleans and stores one upload. Text is stored as it is, once it is known to be UTF-8. */
export async function storeUpload(workspaceId: string, raw: Buffer, declared: UploadType | 'text/plain' | 'application/pdf', dataDir = config.dataDir): Promise<UploadedImage> {
  if (raw.length === 0) throw new UploadError(400, 'an empty body');
  if (raw.length > MAX_UPLOAD_BYTES) throw new UploadError(413, `over ${MAX_UPLOAD_BYTES / 1048576} MB`);
  if (declared === 'application/pdf') {
    if (raw.length < 5 || raw.toString('latin1', 0, 5) !== '%PDF-') throw new UploadError(415, 'not a PDF');
    const stored = writeUpload(workspaceId, raw, 'pdf', dataDir);
    return { ...stored, url: '', contentType: 'application/pdf', bytes: raw.length, width: null, height: null };
  }
  if (declared === 'text/plain') {
    if (!isUtf8(raw)) throw new UploadError(415, 'not UTF-8 text');
    const stored = writeUpload(workspaceId, raw, 'txt', dataDir);
    return { ...stored, url: '', contentType: 'text/plain', bytes: raw.length, width: null, height: null };
  }
  const img = await cleanImage(raw, declared);
  const stored = writeUpload(workspaceId, img.bytes, img.ext, dataDir);
  return { ...stored, url: mediaUrl(stored.path), contentType: img.type, bytes: img.bytes.length, width: img.width, height: img.height };
}

/** Writes one upload under a new id, readable by this user only. `path` is its real path. */
function writeUpload(workspaceId: string, bytes: Buffer, ext: 'png' | 'jpg' | 'txt' | 'pdf', dataDir: string): { id: string; path: string } {
  const dir = uploadDir(workspaceId, dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomBytes(8).toString('hex');
  const file = path.join(dir, `${id}.${ext}`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { id, path: fs.realpathSync(file) };
}

/**
 * The real paths of a message's `attachments`: each must be a file this route stored for that Workspace (so a phone
 * can't point the agent at any other file on the Mac). Throws on the first that isn't.
 */
export function attachmentPaths(workspaceId: string, v: unknown, dataDir = config.dataDir): string[] {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new UploadError(400, 'attachments must be a list of upload paths');
  if (v.length > MAX_ATTACHMENTS) throw new UploadError(400, `at most ${MAX_ATTACHMENTS} attachments`);
  let root: string;
  try {
    root = fs.realpathSync(uploadDir(workspaceId, dataDir));
  } catch {
    if (v.length) throw new UploadError(400, 'no such upload');
    return [];
  }
  return v.map((p) => {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw new UploadError(400, 'no such upload');
    let real: string;
    try {
      real = fs.realpathSync(p);
    } catch {
      throw new UploadError(400, 'no such upload');
    }
    if (path.dirname(real) !== root || !/^[0-9a-f]{16}\.(?:png|jpg)$/.test(path.basename(real)) || !fs.statSync(real).isFile()) {
      throw new UploadError(400, 'no such upload');
    }
    return real;
  });
}

/** The text an agent gets: yours, then each image's absolute path on its own line. */
export function withAttachments(text: string, paths: readonly string[]): string {
  if (!paths.length) return text;
  return [text.trim(), paths.join('\n')].filter(Boolean).join('\n\n');
}

// ---- The route --------------------------------------------------------------------------------

/** `POST /workspaces/:id/uploads` (see the top of this file). */
export function uploadsRouter(fleet: Pick<Fleet, 'state'>, opts: { now?: () => number; dataDir?: string } = {}) {
  const r = express.Router();
  const limiter = new RateLimiter(UPLOADS_PER_MINUTE, 60_000, opts.now);
  r.post(
    '/workspaces/:id/uploads',
    // Turned away before the body is read: an unknown Workspace, a type we don't take, or a caller over the limit.
    (req: Request, res: Response, next) => {
      // Answered without reading the body, so don't keep the socket for the rest of it.
      res.setHeader('Connection', 'close');
      if (!fleet.state.workspaces.some((w) => w.id === req.params.id)) return void res.status(404).json({ error: 'Workspace not found' });
      if (!declaredWorkspaceType(req.headers['content-type'])) return void res.status(415).json({ error: `Content-Type must be one of ${WORKSPACE_UPLOAD_TYPES.join(', ')}` });
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) return void res.status(413).json({ error: `over ${MAX_UPLOAD_BYTES / 1048576} MB` });
      const device = res.locals.device as LanDevice | undefined;
      if (!limiter.hit(device ? `device:${device.id}` : 'local')) {
        res.setHeader('Retry-After', '60');
        return void res.status(429).json({ error: 'too many uploads; wait a minute' });
      }
      res.removeHeader('Connection');
      next();
    },
    express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    async (req: Request, res: Response) => {
      try {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        res.json(await storeUpload(String(req.params.id), body, declaredWorkspaceType(req.headers['content-type'])!, opts.dataDir));
      } catch (err) {
        res.status(err instanceof UploadError ? err.status : 500).json({ error: (err as Error).message });
      }
    },
  );
  return r;
}
