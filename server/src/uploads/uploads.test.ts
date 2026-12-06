import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';

/**
 * Chat image uploads (uploads.ts): what is accepted (png/jpeg/heic/webp by header and magic number, 15 MB), that
 * location metadata never reaches the disk (JPEG APP1/APP13, PNG text/eXIf) while a JPEG's orientation survives, that
 * HEIC becomes JPEG, that a message may only name this Workspace's own uploads, and the route's limits. A Workspace
 * upload may also be UTF-8 text (a large paste): stored as it is, never served, and not an idea upload.
 */

const { config } = await import('../config.ts');
const u = await import('./uploads.ts');
const { servablePath } = await import('../media/media.ts');

const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201ffa65a2b0000000049454e44ae426082', 'hex');
const hasSips = fs.existsSync('/usr/bin/sips');

/** A real w×h RGB PNG (a gradient), with correct CRCs, for sips to convert. */
function rgbPng(w: number, h: number): Buffer {
  const c = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const rows: Buffer[] = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) row.set([(x * 255) / w, (y * 255) / h, 128], 1 + x * 3);
    rows.push(row);
  }
  return Buffer.concat([png.subarray(0, 8), c('IHDR', ihdr), c('IDAT', zlib.deflateSync(Buffer.concat(rows))), c('IEND', Buffer.alloc(0))]);
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  // The CRC isn't checked by the stripper, so zeros do for a test.
  return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
}

/** The 1×1 PNG with a location in a text chunk and an eXIf chunk, before IEND. */
function pngWithMetadata(): Buffer {
  const iend = png.length - 12;
  return Buffer.concat([png.subarray(0, iend), chunk('tEXt', Buffer.from('GPS\0lat 40.7128 N')), chunk('eXIf', Buffer.from('MM\0*GPSDATA')), png.subarray(iend)]);
}

/** An Exif APP1 with Orientation = `o` and a fake GPS IFD marker in it. */
function exifApp1(o: number): Buffer {
  const tiff = Buffer.alloc(8 + 2 + 24 + 4 + 16);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(2, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(o, 18);
  tiff.writeUInt16LE(0x8825, 22); // GPS IFD pointer
  tiff.writeUInt16LE(4, 24);
  tiff.writeUInt32LE(1, 26);
  tiff.writeUInt32LE(38, 30);
  tiff.write('GPSLAT40.7128N!!', 38, 'latin1');
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}

function scratch() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-upload-test-'));
}

/** A real 8×6 JPEG, from `sips`. */
function sipsJpeg(): Buffer {
  const dir = scratch();
  fs.writeFileSync(path.join(dir, 'a.png'), rgbPng(8, 6));
  execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', path.join(dir, 'a.png'), '--out', path.join(dir, 'a.jpg')], { stdio: 'ignore' });
  const j = fs.readFileSync(path.join(dir, 'a.jpg'));
  fs.rmSync(dir, { recursive: true, force: true });
  return j;
}

/** That JPEG with an Exif block holding orientation 6 and a GPS marker. */
function jpegWithExif(): Buffer {
  const j = sipsJpeg();
  // An IPTC APP13 with a city in it too.
  const iptcData = Buffer.from('Photoshop 3.0\0NYC', 'latin1');
  const iptc = Buffer.concat([Buffer.from([0xff, 0xed, 0, iptcData.length + 2]), iptcData]);
  return Buffer.concat([j.subarray(0, 2), exifApp1(6), iptc, j.subarray(2)]);
}

test('sniff and declaredType', () => {
  assert.equal(u.sniff(png), 'image/png');
  assert.equal(u.sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(u.sniff(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'image/webp');
  assert.equal(u.sniff(Buffer.from('\0\0\0\x18ftypheic\0\0\0\0', 'latin1')), 'image/heic');
  assert.equal(u.sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(u.sniff(Buffer.from('GIF89a')), null, 'gif is not taken');
  assert.equal(u.declaredType('image/png'), 'image/png');
  assert.equal(u.declaredType('image/JPG; charset=x'), 'image/jpeg');
  assert.equal(u.declaredType('image/heif'), 'image/heic');
  assert.equal(u.declaredType('image/svg+xml'), null);
  assert.equal(u.declaredType('application/json'), null);
  assert.equal(u.declaredType(undefined), null);
});

test('stripPng drops text, time and eXIf chunks and keeps the image', () => {
  const out = u.stripPng(pngWithMetadata());
  assert.deepEqual(out.bytes, png);
  assert.equal(out.width, 1);
  assert.equal(out.height, 1);
  assert.throws(() => u.stripPng(png.subarray(0, 40)), /damaged/);
});

test('stripJpeg drops Exif (GPS) and IPTC, keeps the orientation alone', { skip: !hasSips && 'needs sips' }, () => {
  const src = jpegWithExif();
  assert.ok(src.includes('GPSLAT'), 'the fixture has a location');
  const out = u.stripJpeg(src);
  assert.ok(!out.bytes.includes('GPSLAT'), 'no GPS left');
  assert.ok(!out.bytes.includes('Photoshop'), 'no IPTC left');
  assert.equal(out.width, 8);
  assert.equal(out.height, 6);
  // The orientation is back as a one-tag Exif block, after the JFIF header.
  const at = out.bytes.indexOf(Buffer.from('Exif\0\0', 'latin1'));
  assert.ok(at > 0);
  assert.equal(out.bytes.readUInt16BE(at - 4), 0xffe1);
  assert.equal(out.bytes.indexOf(Buffer.from('Exif\0\0', 'latin1'), at + 1), -1, 'one Exif block');
  const tiff = out.bytes.subarray(at + 6);
  assert.equal(tiff.readUInt16BE(10), 0x0112);
  assert.equal(tiff.readUInt16BE(18), 6);
  // And it still decodes. (`sips -g orientation` doesn't report it, but ImageIO's CGImageSource reads 6 back.)
  const dir = scratch();
  fs.writeFileSync(path.join(dir, 'b.jpg'), out.bytes);
  const info = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', path.join(dir, 'b.jpg')]).toString();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.match(info, /pixelWidth: 8/);
});

test('stripJpeg with no Exif adds none', { skip: !hasSips && 'needs sips' }, () => {
  const plain = sipsJpeg();
  assert.notEqual(plain.readUInt16BE(2), 0xffe1, 'the fixture has no Exif');
  const out = u.stripJpeg(plain);
  assert.notEqual(out.bytes.readUInt16BE(2), 0xffe1, 'no Exif block added');
  assert.throws(() => u.stripJpeg(Buffer.from([0xff, 0xd8, 0x00, 0x00])), /damaged/);
});

test('cleanImage: the bytes must match the declared type', async () => {
  await assert.rejects(u.cleanImage(png, 'image/jpeg'), (e: any) => e.status === 415);
  await assert.rejects(u.cleanImage(Buffer.from('hello'), 'image/png'), (e: any) => e.status === 415);
  const out = await u.cleanImage(pngWithMetadata(), 'image/png');
  assert.equal(out.type, 'image/png');
  assert.equal(out.ext, 'png');
});

test('cleanImage: HEIC becomes a JPEG without metadata', { skip: !hasSips && 'needs sips' }, async () => {
  const dir = scratch();
  fs.writeFileSync(path.join(dir, 'a.png'), rgbPng(8, 6));
  try {
    execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', path.join(dir, 'a.png'), '--out', path.join(dir, 'a.heic')], { stdio: 'ignore' });
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    return; // this Mac can't encode HEIC
  }
  const heic = fs.readFileSync(path.join(dir, 'a.heic'));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(u.sniff(heic), 'image/heic');
  const out = await u.cleanImage(heic, 'image/heic');
  assert.equal(out.type, 'image/jpeg');
  assert.equal(out.ext, 'jpg');
  assert.equal(u.sniff(out.bytes), 'image/jpeg');
  assert.equal(out.width, 8);
  assert.equal(out.height, 6);
  assert.ok(!out.bytes.includes('Exif'), 'no Exif');
});

test('storeUpload writes under <dataDir>/uploads/<workspace>, servable by /api/media', async () => {
  const img = await u.storeUpload('wsA', pngWithMetadata(), 'image/png');
  const data = fs.realpathSync(config.dataDir);
  assert.equal(path.dirname(img.path), path.join(data, 'uploads', 'wsA'));
  assert.match(path.basename(img.path), /^[0-9a-f]{16}\.png$/);
  assert.equal(img.url, `/api/media?path=${encodeURIComponent(img.path)}`);
  assert.equal(img.contentType, 'image/png');
  assert.equal(img.bytes, png.length);
  assert.deepEqual(fs.readFileSync(img.path), png);
  assert.equal(servablePath(img.path), img.path);
  assert.equal(path.basename(u.uploadDir('../../etc')), '______etc');
  await assert.rejects(u.storeUpload('wsA', Buffer.alloc(0), 'image/png'), (e: any) => e.status === 400);
  await assert.rejects(u.storeUpload('wsA', Buffer.alloc(u.MAX_UPLOAD_BYTES + 1), 'image/png'), (e: any) => e.status === 413);
});

test('storeUpload: text/plain is stored byte for byte as .txt, and never served', async () => {
  const text = Buffer.from('\ufeffa paste with ünicode 🐑\r\nand lines\n', 'utf8');
  const up = await u.storeUpload('wsA', text, 'text/plain');
  assert.equal(path.dirname(up.path), path.join(fs.realpathSync(config.dataDir), 'uploads', 'wsA'));
  assert.match(path.basename(up.path), /^[0-9a-f]{16}\.txt$/);
  assert.deepEqual({ ...up, id: '', path: '' }, { id: '', path: '', url: '', contentType: 'text/plain', bytes: text.length, width: null, height: null });
  assert.deepEqual(fs.readFileSync(up.path), text);
  assert.equal(fs.statSync(up.path).mode & 0o777, 0o600);
  assert.equal(servablePath(up.path), null);
  // `attachments` names images: the Mac puts a paste's path straight in the text.
  assert.throws(() => u.attachmentPaths('wsA', [up.path]), /no such upload/);
  await assert.rejects(u.storeUpload('wsA', Buffer.from([0xff, 0xfe, 0x41]), 'text/plain'), (e: any) => e.status === 415);
  await assert.rejects(u.storeUpload('wsA', png, 'text/plain'), (e: any) => e.status === 415, 'an image named text');
  await assert.rejects(u.storeUpload('wsA', Buffer.alloc(0), 'text/plain'), (e: any) => e.status === 400);
  await assert.rejects(u.storeUpload('wsA', Buffer.alloc(u.MAX_UPLOAD_BYTES + 1, 0x61), 'text/plain'), (e: any) => e.status === 413);
});

test('declaredWorkspaceType adds text/plain; declaredType (idea uploads) stays images only', () => {
  assert.equal(u.declaredType('text/plain'), null);
  assert.equal(u.declaredWorkspaceType('text/plain'), 'text/plain');
  assert.equal(u.declaredWorkspaceType('Text/Plain; charset="UTF-8"'), 'text/plain');
  assert.equal(u.declaredWorkspaceType('text/plain; charset=utf-16'), null);
  assert.equal(u.declaredWorkspaceType('text/html'), null);
  assert.equal(u.declaredWorkspaceType('image/jpg'), 'image/jpeg');
  assert.equal(u.declaredWorkspaceType(undefined), null);
});

test('attachmentPaths: only this Workspace’s own uploads', async (t) => {
  const a = await u.storeUpload('wsA', png, 'image/png');
  const b = await u.storeUpload('wsB', png, 'image/png');
  assert.deepEqual(u.attachmentPaths('wsA', [a.path]), [a.path]);
  assert.deepEqual(u.attachmentPaths('wsA', undefined), []);
  assert.deepEqual(u.attachmentPaths('wsA', []), []);
  assert.throws(() => u.attachmentPaths('wsA', [b.path]), /no such upload/, 'another Workspace');
  assert.throws(() => u.attachmentPaths('wsA', ['/etc/hosts']), /no such upload/);
  assert.throws(() => u.attachmentPaths('wsA', [path.join(path.dirname(a.path), '..', 'wsB', path.basename(b.path))]), /no such upload/);
  assert.throws(() => u.attachmentPaths('wsA', ['relative.png']), /no such upload/);
  assert.throws(() => u.attachmentPaths('wsA', 'x'), /list/);
  assert.throws(() => u.attachmentPaths('wsA', Array(u.MAX_ATTACHMENTS + 1).fill(a.path)), /at most/);
  assert.throws(() => u.attachmentPaths('wsNone', [a.path]), /no such upload/);
  // A symlink planted in the folder pointing elsewhere is refused (its real path is outside).
  const outside = scratch();
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'x.png'), png);
  const link = path.join(path.dirname(a.path), 'aaaaaaaaaaaaaaaa.png');
  fs.symlinkSync(path.join(outside, 'x.png'), link);
  t.after(() => fs.rmSync(link, { force: true }));
  assert.throws(() => u.attachmentPaths('wsA', [link]), /no such upload/);
});

test('withAttachments: the text, then each path on its own line', () => {
  assert.equal(u.withAttachments('look', []), 'look');
  assert.equal(u.withAttachments('look at these ', ['/a/1.png', '/a/2.jpg']), 'look at these\n\n/a/1.png\n/a/2.jpg');
  assert.equal(u.withAttachments('', ['/a/1.png']), '/a/1.png');
});

// ---- the route -------------------------------------------------------------------------------

function post(port: number, p: string, body: Buffer, type?: string, extra: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: p, headers: { ...(type ? { 'content-type': type } : {}), 'content-length': body.length, ...extra } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let parsed: any = text;
          try {
            parsed = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode!, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('POST /workspaces/:id/uploads', async (t) => {
  let clock = 0;
  const fleet = { state: { workspaces: [{ id: 'w1' }] } } as any;
  const app = express();
  const api = express.Router();
  api.use(express.json({ limit: '256kb' })); // as in http/routes.ts: must leave image bodies alone
  api.use((_req, res, next) => {
    if (_req.headers['x-device']) res.locals.device = { id: _req.headers['x-device'] };
    next();
  });
  api.use(u.uploadsRouter(fleet, { now: () => clock }));
  app.use('/api', api);
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const ok = await post(port, '/api/workspaces/w1/uploads', pngWithMetadata(), 'image/png');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.contentType, 'image/png');
  assert.deepEqual(fs.readFileSync(ok.body.path), png, 'stored without its text chunk');

  assert.equal((await post(port, '/api/workspaces/nope/uploads', png, 'image/png')).status, 404);
  assert.equal((await post(port, '/api/workspaces/w1/uploads', png, 'image/svg+xml')).status, 415);
  assert.equal((await post(port, '/api/workspaces/w1/uploads', png)).status, 415, 'no type');
  // JSON is turned away too (by the router's JSON parser first, as in http/routes.ts).
  assert.ok([400, 415].includes((await post(port, '/api/workspaces/w1/uploads', png, 'application/json')).status));
  assert.equal((await post(port, '/api/workspaces/w1/uploads', png, 'image/jpeg')).status, 415, 'bytes and type disagree');
  assert.equal((await post(port, '/api/workspaces/w1/uploads', Buffer.alloc(0), 'image/png')).status, 400);
  const big = await post(port, '/api/workspaces/w1/uploads', Buffer.alloc(16), 'image/png', { 'content-length': String(u.MAX_UPLOAD_BYTES + 1) }).catch(() => ({ status: 413 }));
  assert.equal(big.status, 413);

  const paste = 'line\n'.repeat(60_000); // over express.json's 256kb: the JSON parser must leave it alone
  const txt = await post(port, '/api/workspaces/w1/uploads', Buffer.from(paste), 'text/plain');
  assert.equal(txt.status, 200, JSON.stringify(txt.body));
  assert.equal(txt.body.contentType, 'text/plain');
  assert.equal(fs.readFileSync(txt.body.path, 'utf8'), paste);
  assert.equal((await post(port, '/api/workspaces/nope/uploads', Buffer.from('x'), 'text/plain')).status, 404);
  assert.equal((await post(port, '/api/workspaces/w1/uploads', Buffer.from('<p>'), 'text/html')).status, 415);
  assert.equal((await post(port, '/api/workspaces/w1/uploads', Buffer.from([0xff, 0xfe]), 'text/plain')).status, 415, 'not UTF-8');
  assert.equal((await post(port, '/api/workspaces/w1/uploads', Buffer.alloc(0), 'text/plain')).status, 400);
  const bigText = await post(port, '/api/workspaces/w1/uploads', Buffer.alloc(16), 'text/plain', { 'content-length': String(u.MAX_UPLOAD_BYTES + 1) }).catch(() => ({ status: 413 }));
  assert.equal(bigText.status, 413);

  // Rate limit, per caller: this phone is cut off, another phone and the Mac are not.
  for (let i = 0; i < u.UPLOADS_PER_MINUTE; i++) await post(port, '/api/workspaces/w1/uploads', png, 'image/png', { 'x-device': 'phone1' });
  const limited = await post(port, '/api/workspaces/w1/uploads', png, 'image/png', { 'x-device': 'phone1' });
  assert.equal(limited.status, 429);
  assert.equal((await post(port, '/api/workspaces/w1/uploads', Buffer.from('x'), 'text/plain', { 'x-device': 'phone1' })).status, 429, 'text shares the limit');
  assert.equal((await post(port, '/api/workspaces/w1/uploads', png, 'image/png', { 'x-device': 'phone2' })).status, 200);
  clock += 60_000;
  assert.equal((await post(port, '/api/workspaces/w1/uploads', png, 'image/png', { 'x-device': 'phone1' })).status, 200, 'a minute later');
});

test('storeUpload: a PDF is stored byte for byte as .pdf, never served or taken as an image attachment', async () => {
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
  const up = await u.storeUpload('wsA', pdf, 'application/pdf');
  assert.match(path.basename(up.path), /^[0-9a-f]{16}\.pdf$/);
  assert.equal(up.contentType, 'application/pdf');
  assert.deepEqual(fs.readFileSync(up.path), pdf);
  assert.equal(u.declaredWorkspaceType('application/pdf'), 'application/pdf');
  assert.equal(u.declaredType('application/pdf'), null, 'idea uploads stay images only');
  await assert.rejects(u.storeUpload('wsA', Buffer.from('not a pdf'), 'application/pdf'), (e: any) => e.status === 415);
  assert.throws(() => u.attachmentPaths('wsA', [up.path]), (e: any) => e.status === 400);
});
