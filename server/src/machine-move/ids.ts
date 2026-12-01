import { createHash } from 'node:crypto';

/**
 * Remapping the source's ids to the destination's. Ids are derived from the export id and the old id, so running an
 * import again finds the same ones. A value is remapped wherever an id stands as a whole token (`req_1a2b3c4d`,
 * `outcome:req_1a2b3c4d`, `agent:w1F0`), in prose as well as in fields, so links in plans and memories keep working.
 */

/** The destination's id for an old one, or undefined for a token that isn't an id of this export. */
export type IdLookup = (id: string) => string | undefined;

const hash = (exportId: string, old: string, n: number) => createHash('sha256').update(`${exportId}\0${old}`).digest('hex').slice(0, n);

/** The destination's id for `old`, in the same shape the store uses for it. */
export function derivedId(exportId: string, old: string, workspaceId: string): string {
  if (/^art-[0-9a-f]{12}$/.test(old)) return `art-${hash(exportId, old, 12)}`;
  const prefix = /^([a-z]+[_-])[0-9a-z-]+$/i.exec(old)?.[1];
  if (prefix && !old.includes(':')) return `${prefix}${hash(exportId, old, 12)}`;
  // A herdr tab or pane: kept under the new Workspace, with a letter herdr never hands out (`m`), so it can't be a live one.
  if (/^[^:]+:t/.test(old)) return `${workspaceId}:mt${hash(exportId, old, 10)}`;
  if (/^[^:]+:p/.test(old)) return `${workspaceId}:mp${hash(exportId, old, 10)}`;
  return `mv_${hash(exportId, old, 12)}`;
}

const TOKEN = /[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)*/g;

function mapToken(token: string, map: IdLookup): string {
  const hit = map(token);
  if (hit !== undefined) return hit;
  if (!token.includes(':')) return token;
  const parts = token.split(':');
  const out: string[] = [];
  // Longest run of parts first: `agent:w1F0:t2` holds the tab id `w1F0:t2`, not the Workspace `w1F0`.
  for (let i = 0; i < parts.length; ) {
    let n = parts.length - i;
    for (; n > 0; n--) {
      const m = map(parts.slice(i, i + n).join(':'));
      if (m !== undefined) {
        out.push(m);
        break;
      }
    }
    if (n === 0) out.push(parts[i]!);
    i += Math.max(1, n);
  }
  return out.join(':');
}

/** A very short id (a Workspace `w1`) is only remapped when it is the whole string: in prose it may be just a word. */
export const mapText = (text: string, map: IdLookup): string => text.replace(TOKEN, (t) => (t.length < 4 && t !== text ? t : mapToken(t, map)));

/** Every string in `value`, object keys included, with its ids remapped. */
export function mapDeep<T>(value: T, map: IdLookup): T {
  if (typeof value === 'string') return mapText(value, map) as T;
  if (Array.isArray(value)) return value.map((v) => mapDeep(v, map)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [mapText(k, map), mapDeep(v, map)])) as T;
  return value;
}

/**
 * The lookup for one import. Every tab and pane of the source Workspace is remapped, listed or not: left alone, `w1F0:t23`
 * would turn into the destination's own `wZ:t23`, an unrelated live tab a card could then point at.
 */
export function idLookup(exportId: string, oldWorkspaceId: string, newWorkspaceId: string, ids: Iterable<string>): IdLookup {
  const known = new Map<string, string>([[oldWorkspaceId, newWorkspaceId]]);
  for (const id of ids) if (id !== oldWorkspaceId) known.set(id, derivedId(exportId, id, newWorkspaceId));
  return (id) => known.get(id) ?? (id.startsWith(`${oldWorkspaceId}:`) && /^[^:]+:[tp][0-9A-Za-z]+$/.test(id) ? derivedId(exportId, id, newWorkspaceId) : undefined);
}
