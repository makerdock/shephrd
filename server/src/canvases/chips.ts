import type { CanvasChip } from '@shephrd/shared';
import { storeUpload } from '../uploads/uploads.ts';
import { ChipError, parseChips, resolveChip } from './resolve.ts';

/**
 * Where a message's `canvasChips` are consumed (the send routes of the Workspace agent and of a Session): each chip of the
 * sender's Workspace is resolved (`resolve.ts`), its fenced subtree text is appended to the message, and its PNG is stored as an
 * upload of that Workspace and returned as an attachment path, exactly like an image the user attached.
 */

export interface WithChips {
  /** The message text with the fenced canvas data appended. */
  text: string;
  /** Upload paths of the rendered PNGs, to go through `withAttachments` with the user's own. */
  images: string[];
  /** Notes for a render that failed (the text is still in `text`). */
  notes: string[];
}

/** A `canvasChips` field is present at all (even an empty list or a non-list), for routes that must refuse it. */
export const carriesChips = (raw: unknown) => raw !== undefined && raw !== null;

/** Whether a message carries chips. A `canvasChips` that is not a list counts as carrying them, so `parseChips` refuses it (400) instead of the message going out without. */
export const hasChips = (raw: unknown) => (raw === undefined || raw === null ? false : !Array.isArray(raw) || raw.length > 0);

/** Throws `ChipError` (400 for a bad chip, 404 for another Workspace's canvas, a missing version or node). */
export async function withCanvasChips(workspaceId: string, text: string, raw: unknown): Promise<WithChips> {
  const chips: CanvasChip[] = parseChips(raw);
  if (!chips.length) return { text, images: [], notes: [] };
  const blocks: string[] = [];
  const images: string[] = [];
  const notes: string[] = [];
  for (const chip of chips) {
    const r = await resolveChip(workspaceId, chip);
    blocks.push(r.text);
    if (r.pictureNote) notes.push(r.pictureNote);
    if (r.png) images.push((await storeUpload(workspaceId, r.png.png, 'image/png')).path);
    else notes.push(`(the picture of canvas ${chip.canvasId} could not be rendered: ${r.renderError})`);
  }
  return { text: [text.trim(), ...blocks, ...notes].filter(Boolean).join('\n\n'), images, notes };
}

export { ChipError };
