import type { ToolImage } from '@shephrd/shared';
import { config } from '../config.ts';
import { looksLikeImage } from './chat-media.ts';
import { mediaUrl, storeMediaFile } from './media.ts';

/**
 * Images in a tool result. A Read of a .png and screenshot tools return `{type:'image', source:{type:'base64', ...}}`
 * blocks inside the `tool_result` content. The transcript keeps the base64, which the chat can't draw, so each block is
 * decoded and stored in the content-addressed media store (`storeMediaFile`, the same store chat images use) and the
 * tool call carries `images` with its `/api/media` URL. Only real image bytes (by magic number) of a known type, at
 * most `TOOL_IMAGE_MAX_BYTES` each and `MAX_TOOL_IMAGES` per result, are kept; anything else is skipped silently.
 */

export const TOOL_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_TOOL_IMAGES = 4;
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export function toolResultImages(content: unknown, dataDir = config.dataDir): ToolImage[] {
  if (!Array.isArray(content)) return [];
  const out: ToolImage[] = [];
  for (const c of content as { type?: string; source?: { type?: string; media_type?: string; data?: string } }[]) {
    if (out.length >= MAX_TOOL_IMAGES) break;
    if (c?.type !== 'image' || c.source?.type !== 'base64' || typeof c.source.data !== 'string') continue;
    const ext = EXT[String(c.source.media_type)];
    // base64 is 4/3 the bytes: refuse before decoding what could not fit anyway.
    if (!ext || c.source.data.length > (TOOL_IMAGE_MAX_BYTES * 4) / 3 + 8) continue;
    try {
      const bytes = Buffer.from(c.source.data, 'base64');
      if (!bytes.length || bytes.length > TOOL_IMAGE_MAX_BYTES || !looksLikeImage(bytes.subarray(0, 16))) continue;
      out.push({ url: mediaUrl(storeMediaFile(`tool.${ext}`, dataDir, bytes)), ...pixelSize(bytes) });
    } catch (err) {
      console.error('[shephrd] tool image not stored:', (err as Error).message);
    }
  }
  return out;
}

/** Width and height from a PNG's IHDR, else nulls (a JPEG's takes a scan; the apps size by the loaded image). */
function pixelSize(b: Buffer): { width: number | null; height: number | null } {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  return { width: null, height: null };
}

