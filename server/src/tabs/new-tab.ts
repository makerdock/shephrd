import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { NewTabImage } from '@shephrd/shared';
import { config } from '../config.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';

/**
 * What a tab opened from the app needs besides herdr calls: its label (taken from the first Message, so herdr and the
 * app show the same name), a free agent name, and the attached images saved where the agent can read them.
 */

/** Longest tab label taken from the first Message. */
const LABEL_MAX = 48;

/** The images a new tab accepts, by MIME type, with the extension they are saved under. */
const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The tab label for a first Message: its first line, whitespace collapsed, cut at a word boundary with an ellipsis. */
export function tabLabelFrom(prompt: string): string {
  const line = prompt.trim().split('\n')[0]!.replace(/\s+/g, ' ').trim();
  if (line.length <= LABEL_MAX) return line;
  const cut = line.slice(0, LABEL_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > LABEL_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s.,;:-]+$/, '')}…`;
}

/**
 * An agent name herdr will accept: `agent.start` refuses a name another agent already has. The kind itself when free,
 * else the kind numbered from 2 (`claude-2`), the way the app numbers `@handle`s.
 */
export function freeAgentName(kind: string, snap: HerdrSnapshot): string {
  const taken = new Set(snap.agents.map((a) => (a.name ?? '').toLowerCase()).filter(Boolean));
  if (!taken.has(kind)) return kind;
  let n = 2;
  while (taken.has(`${kind}-${n}`)) n++;
  return `${kind}-${n}`;
}

/** Refuses a body the route shouldn't save: wrong type, too many, too big or not base64. */
export function checkImages(images: unknown): NewTabImage[] {
  if (images === undefined) return [];
  if (!Array.isArray(images)) throw new Error('images must be an array');
  if (images.length > MAX_IMAGES) throw new Error(`at most ${MAX_IMAGES} images`);
  return images.map((img, i) => {
    const { mime, data } = (img ?? {}) as Partial<NewTabImage>;
    if (typeof mime !== 'string' || !IMAGE_EXT[mime]) throw new Error(`image ${i + 1}: must be PNG, JPEG, GIF or WebP`);
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error(`image ${i + 1}: data must be base64`);
    if ((data.length * 3) / 4 > MAX_IMAGE_BYTES) throw new Error(`image ${i + 1}: larger than 10 MB`);
    return { mime, data };
  });
}

/** Saves the images in `<dataDir>/uploads/<id>/` and returns their absolute paths. */
export async function saveImages(images: NewTabImage[]): Promise<string[]> {
  if (!images.length) return [];
  const dir = path.join(config.dataDir, 'uploads', randomUUID());
  await mkdir(dir, { recursive: true });
  return Promise.all(
    images.map(async (img, i) => {
      const file = path.join(dir, `image-${i + 1}.${IMAGE_EXT[img.mime]}`);
      await writeFile(file, Buffer.from(img.data, 'base64'));
      return file;
    }),
  );
}

/** The first Message with the saved images' paths after it, one per line, for the agent to open. */
export function withImagePaths(prompt: string, paths: string[]): string {
  if (!paths.length) return prompt;
  return `${prompt}\n\nAttached image${paths.length > 1 ? 's' : ''}:\n${paths.map((p) => `- ${p}`).join('\n')}`;
}

/**
 * Absolute image paths in a message, as pasted from a screenshot tool: they may hold spaces
 * (`/Users/me/Library/Application Support/CleanShot/media/x/CleanShot 2026-11-22 at 03.29.08@2x.png`). Each candidate
 * runs from a `/` or `~/` at a word start to the nearest image extension, and counts only if the file exists. The Mac
 * app's `Links.imagePaths` matches the same way.
 */
export function imagePathsIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|[\s"'(])((?:~\/|\/)[^\n"'<>]*?\.(?:png|jpe?g|gif|webp))(?=$|[\s"'),;:!?]|\.(?:\s|$))/gim)) {
    const raw = m[1]!;
    const p = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
    if (!out.includes(p) && existsSync(p)) out.push(p);
  }
  return out.slice(0, MAX_IMAGES);
}

/** The API's limit per image. */
export const MAX_BLOCK_BYTES = 5 * 1024 * 1024;
/** All the blocks of one message together (the request body is capped too); later images fall back to their paths. */
export const MAX_BLOCKS_TOTAL_BYTES = 12 * 1024 * 1024;
const MIME_OF: Record<string, 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/**
 * The images whose paths a message names, as base64 image blocks for a model to see (the Workspace agent's SDK backend,
 * which keeps the paths in the text too). An image over `MAX_BLOCK_BYTES`, one past `MAX_BLOCKS_TOTAL_BYTES` in all, or an
 * unreadable one is skipped: the agent still has its path.
 */
export function imageBlocks(text: string) {
  const blocks: { type: 'image'; source: { type: 'base64'; media_type: (typeof MIME_OF)[string]; data: string } }[] = [];
  let total = 0;
  for (const p of imagePathsIn(text)) {
    const media = MIME_OF[path.extname(p).slice(1).toLowerCase()];
    try {
      const size = statSync(p).size;
      if (!media || size > MAX_BLOCK_BYTES || total + size > MAX_BLOCKS_TOTAL_BYTES) continue;
      total += size;
      blocks.push({ type: 'image', source: { type: 'base64', media_type: media, data: readFileSync(p).toString('base64') } });
    } catch {
      // Gone or unreadable: the agent still has the path.
    }
  }
  return blocks;
}
