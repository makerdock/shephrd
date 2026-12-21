import type { FigmaLink } from '@shephrd/shared';

/**
 * Parse a pasted figma.com link into a file key and an optional node id. Pure: no network, nothing is opened. Only
 * `https://figma.com` and `https://www.figma.com` are accepted (no userinfo, no port), and only the kinds the REST API reads.
 * A branch link (`/design/<key>/branch/<branchKey>/…`) names the branch's own key, which is the one the API takes.
 */

const KEY = /^[A-Za-z0-9]{10,64}$/;
const KINDS = new Set(['design', 'file', 'proto', 'board']);
const NAME_MAX = 140;

export class FigmaLinkError extends Error {}

const slug = (s: string | undefined): string | null => {
  if (!s) return null;
  let t: string;
  try {
    t = decodeURIComponent(s).replace(/[+_]/g, ' ');
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\u0000-\u001f\u007f`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
  return t || null;
};

/** `1-2` or `1%3A2` or `1:2` → `1:2`; anything else is null. */
export function nodeIdOf(raw: string | null): string | null {
  if (!raw) return null;
  let v = raw;
  try {
    v = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const m = /^(\d{1,12})[-:](\d{1,12})(?:[;:-]\d{1,12}[-:]\d{1,12})*$/.exec(v);
  return m ? `${m[1]}:${m[2]}` : null;
}

export function parseFigmaLink(input: unknown): FigmaLink {
  if (typeof input !== 'string' || input.length > 2048) throw new FigmaLinkError('not a Figma link');
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new FigmaLinkError('not a Figma link');
  }
  if (u.protocol !== 'https:' || (u.hostname !== 'figma.com' && u.hostname !== 'www.figma.com') || u.username || u.password || u.port) {
    throw new FigmaLinkError('only https://www.figma.com links are accepted');
  }
  const parts = u.pathname.split('/').filter(Boolean);
  const kind = parts[0];
  if (!kind || !KINDS.has(kind)) throw new FigmaLinkError('this Figma link is not a design, file, prototype or board');
  const i = 1;
  let key = parts[i];
  let name: string | undefined = parts[i + 1];
  if (parts[i + 1] === 'branch' && parts[i + 2]) {
    key = parts[i + 2];
    name = parts[i + 3];
  }
  if (!key || !KEY.test(key)) throw new FigmaLinkError('the link has no file key');
  return { fileKey: key, nodeId: nodeIdOf(u.searchParams.get('node-id')), kind: kind as FigmaLink['kind'], name: slug(name) };
}
