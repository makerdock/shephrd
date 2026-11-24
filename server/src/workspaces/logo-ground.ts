import { inflateSync } from 'node:zlib';

/**
 * Which ground a logo needs. A transparent logo whose marks are white disappears on a light tile, and a black one on a
 * dark tile (the Mac app is dark, the iPhone follows the system), so the server looks at the 256 px PNG once and tells
 * the clients: `dark` (light marks on transparent), `light` (dark marks on transparent), or null (opaque, or mid-tone
 * marks that read on either).
 */
export type LogoGround = 'dark' | 'light' | null;

/** 8-bit, non-interlaced PNG (grey, grey+alpha, RGB, RGBA) to raw pixels; null for anything else. */
export function decodePng(buf: Buffer): { width: number; height: number; channels: number; data: Buffer } | null {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  for (let i = 8; i + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('ascii', i + 4, i + 8);
    const body = buf.subarray(i + 8, i + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, color, , , interlace] = [body[8], body[9], body[10], body[11], body[12]];
      channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color!] ?? 0;
      if (depth !== 8 || interlace !== 0 || !channels) return null;
    } else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    i += 12 + len;
  }
  if (!width || !height || !idat.length) return null;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return null;
  const data = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? data[y * stride + x - channels]! : 0;
      const b = y > 0 ? data[(y - 1) * stride + x]! : 0;
      const c = x >= channels && y > 0 ? data[(y - 1) * stride + x - channels]! : 0;
      let v = row[x]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      data[y * stride + x] = v & 0xff;
    }
  }
  return { width, height, channels, data };
}

/** The ground a PNG logo needs (see `LogoGround`). */
export function logoGround(png: Buffer): LogoGround {
  const img = decodePng(png);
  if (!img || (img.channels !== 4 && img.channels !== 2)) return null;
  const { data, channels } = img;
  const pixels = data.length / channels;
  let clear = 0;
  let marks = 0;
  let lum = 0;
  for (let i = 0; i < data.length; i += channels) {
    const alpha = data[i + channels - 1]!;
    if (alpha < 16) clear++;
    if (alpha >= 128) {
      marks++;
      lum += channels === 4 ? (0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!) / 255 : data[i]! / 255;
    }
  }
  // Mostly opaque (an app icon, a rounded tile whose corners are the only clear pixels): it brings its own ground.
  if (clear / pixels < 0.15 || !marks) return null;
  const mean = lum / marks;
  return mean > 0.62 ? 'dark' : mean < 0.38 ? 'light' : null;
}
