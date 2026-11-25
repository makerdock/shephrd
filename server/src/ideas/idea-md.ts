import type { IdeaItemId } from '@shephrd/shared';

/**
 * `IDEA.md`, an idea's source of truth (human-editable). Shephrd writes this shape:
 *
 * ```md
 * # <Name>
 *
 * <one-paragraph pitch>
 *
 * ## Checklist
 * - [ ] Research — research/RESEARCH.md
 * - [ ] PRD — docs/PRD.md
 * - [ ] User flows — docs/FLOWS.md
 * - [ ] Screens — docs/SCREENS.md
 * - [ ] Landing page — landing/
 * - [ ] Brand & design system — design/brand/
 * ```
 *
 * and reads any reasonable shape an agent or a person wrote: the name is the first `# ` heading (a trailing "— idea" is
 * dropped; the folder name when there is none), the pitch a `## Pitch` section, else the first paragraph after the
 * heading (a leading `**Pitch:**` label is dropped). Checklist items are any `- [ ]` / `- [x]` line, matched to an item
 * by keyword, case-insensitively: `prd|product requirements` → prd, `flow` → flows, `screen` → screens, `logo|brand` →
 * brand, then (only for a line none of those took) `research|competit` → research, `landing` → landing. The first path
 * the line names (a Markdown link, a `(path)`, or a path after `—`) is where that item's output lives; else the default
 * below. A missing item counts as unchecked.
 *
 * Research and Landing page came later (`added`): an idea whose IDEA.md has no line for one of them, i.e. every idea
 * made before they existed, does not have that item at all (`itemsOf`), so it keeps its four steps and its 4/4.
 *
 * Writing back (`setChecked`) changes only the one checkbox it owns, or adds that item's line when it is missing; every
 * other byte of the file stays as it was.
 */

export interface IdeaItemSpec {
  id: IdeaItemId;
  label: string;
  /** Where the output goes by default, idea-relative; a trailing `/` is a folder. */
  path: string;
  keywords: RegExp;
  /** Added after the first four: an idea has it only when its IDEA.md has its line (`itemsOf`). */
  added?: boolean;
  /**
   * A folder item whose `files` are only these, under its path (a trailing `/` is a folder's files), rather than every
   * file in the folder: the landing page's source and `node_modules` stay out of the checklist.
   */
  outputs?: readonly string[];
}

export const IDEA_ITEMS: readonly IdeaItemSpec[] = [
  { id: 'research', label: 'Research', path: 'research/RESEARCH.md', keywords: /research|competit/i, added: true },
  { id: 'prd', label: 'PRD', path: 'docs/PRD.md', keywords: /\bprd\b|product requirements/i },
  { id: 'flows', label: 'User flows', path: 'docs/FLOWS.md', keywords: /flow/i },
  { id: 'screens', label: 'Screens', path: 'docs/SCREENS.md', keywords: /screen/i },
  { id: 'landing', label: 'Landing page', path: 'landing/', keywords: /landing/i, added: true, outputs: ['LANDING.md', 'shots/'] },
  { id: 'brand', label: 'Brand & design system', path: 'design/brand/', keywords: /logo|brand/i },
];

/** The brand item's label on an idea without a landing page: the older step, three logo directions from the PRD. */
export const LEGACY_BRAND_LABEL = 'Logo & branding';

/** Keywords are tried in this order: the first four first, so an older line that says "research" stays the PRD's. */
const MATCH_ORDER: readonly IdeaItemSpec[] = [...IDEA_ITEMS.filter((s) => !s.added), ...IDEA_ITEMS.filter((s) => s.added)];

export interface ParsedItem {
  checked: boolean;
  /** The path the line names, or the default. */
  path: string;
  /** 0-based line index in the file, or null when the item has no line. */
  line: number | null;
}

export interface ParsedIdea {
  name: string;
  pitch: string;
  items: Record<IdeaItemId, ParsedItem>;
}

const CHECK_LINE = /^(\s*[-*+]\s+\[)([ xX])(\]\s*)(.*)$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;

/** Lines without their endings (`\n` or `\r\n`), so a write-back can put each back exactly. */
function splitLines(text: string): { lines: string[]; eols: string[] } {
  const lines: string[] = [];
  const eols: string[] = [];
  const re = /\r?\n/g;
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    lines.push(text.slice(at, m.index));
    eols.push(m[0]);
    at = m.index + m[0].length;
  }
  lines.push(text.slice(at));
  eols.push('');
  return { lines, eols };
}

/** The item a checklist line is about, or null. */
export function itemOfLine(rest: string): IdeaItemId | null {
  for (const spec of MATCH_ORDER) if (spec.keywords.test(rest)) return spec.id;
  return null;
}

/**
 * The items this idea has, in order: the first four always, an `added` one (Research, Landing page) only when its
 * IDEA.md has a line for it. An idea made before those existed keeps exactly its four.
 */
export function itemsOf(parsed: Pick<ParsedIdea, 'items'>): IdeaItemSpec[] {
  return IDEA_ITEMS.filter((s) => !s.added || parsed.items[s.id].line !== null);
}

/** Whether the idea has a Landing page step, so its brand step derives a design system from the landing page. */
export const hasLanding = (parsed: Pick<ParsedIdea, 'items'>) => parsed.items.landing.line !== null;

/** An idea-relative path that stays inside the idea: no absolute path, no `..`, no URL, no dotfile segment. */
export function safeRelative(p: string): string | null {
  const t = p.trim().replace(/^\.\//, '');
  if (!t || t.length > 300 || t.includes('\0') || t.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('/') || t.startsWith('~')) return null;
  const parts = t.split('/');
  if (parts.some((s, i) => s === '..' || s === '.' || s.startsWith('.') || (s === '' && i !== parts.length - 1))) return null;
  return t;
}

/** The first path a checklist line names: a Markdown link's target, a `(path)`, or a path after `—`/`-`/`:`. */
export function pathOfLine(rest: string): string | null {
  const candidates: string[] = [];
  for (const m of rest.matchAll(/\]\(([^)\s]+)\)/g)) candidates.push(m[1]!);
  for (const m of rest.matchAll(/\(([^)\s]+)\)/g)) candidates.push(m[1]!);
  for (const m of rest.matchAll(/`([^`\s]+)`/g)) candidates.push(m[1]!);
  for (const m of rest.matchAll(/(?:^|\s)([A-Za-z0-9_][\w.-]*(?:\/[\w.-]*)+|[\w-]+\.md)(?=$|[\s,;)])/g)) candidates.push(m[1]!);
  for (const c of candidates) {
    if (!c.includes('/') && !/\.md$/i.test(c)) continue;
    const ok = safeRelative(c);
    if (ok) return ok;
  }
  return null;
}

/** A title without a trailing "— idea" / "- Idea" / ": idea". */
function cleanName(h: string): string {
  return h.replace(/\s*[—–:-]\s*idea\s*$/i, '').trim() || h.trim();
}

/** A pitch paragraph without a leading `**Pitch:**` / `Pitch:` label, on one line. */
function cleanPitch(p: string): string {
  return p
    .replace(/^\s*(?:\*\*|__)?pitch:?(?:\*\*|__)?:?\s*/i, '')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

export function parseIdeaMd(text: string, folder: string): ParsedIdea {
  const { lines } = splitLines(text);
  let name = '';
  let titleAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = HEADING.exec(lines[i]!);
    if (m && m[1] === '#') {
      name = cleanName(m[2]!);
      titleAt = i;
      break;
    }
  }

  // A `## Pitch` section wins; else the first paragraph after the title (before any other heading or list).
  let pitch = '';
  const pitchAt = lines.findIndex((l) => /^#{2,6}\s+pitch\s*#*\s*$/i.test(l));
  const paragraphFrom = (start: number) => {
    const out: string[] = [];
    for (let i = start; i < lines.length; i++) {
      const l = lines[i]!;
      if (!l.trim()) {
        if (out.length) break;
        continue;
      }
      if (HEADING.test(l) || CHECK_LINE.test(l)) break;
      out.push(l);
    }
    return out.join('\n');
  };
  if (pitchAt >= 0) pitch = cleanPitch(paragraphFrom(pitchAt + 1));
  if (!pitch) pitch = cleanPitch(paragraphFrom(titleAt + 1));

  const items = Object.fromEntries(IDEA_ITEMS.map((s) => [s.id, { checked: false, path: s.path, line: null } as ParsedItem])) as Record<IdeaItemId, ParsedItem>;
  for (let i = 0; i < lines.length; i++) {
    const m = CHECK_LINE.exec(lines[i]!);
    if (!m) continue;
    const id = itemOfLine(m[4]!);
    if (!id || items[id].line !== null) continue;
    items[id] = { checked: m[2] !== ' ', path: pathOfLine(m[4]!) ?? items[id].path, line: i };
  }
  return { name: name || folder, pitch, items };
}

/** The line Shephrd writes for an item. */
export function itemLine(id: IdeaItemId, checked: boolean): string {
  const spec = IDEA_ITEMS.find((s) => s.id === id)!;
  return `- [${checked ? 'x' : ' '}] ${spec.label} — ${spec.path}`;
}

/**
 * IDEA.md with item `id` checked or unchecked. Only that line's checkbox changes; a missing item gets its line after
 * the last checklist line (or a new `## Checklist` section at the end). Everything else is kept byte for byte.
 */
export function setChecked(text: string, id: IdeaItemId, checked: boolean): string {
  const { lines, eols } = splitLines(text);
  const parsed = parseIdeaMd(text, '');
  const at = parsed.items[id].line;
  if (at !== null) {
    const m = CHECK_LINE.exec(lines[at]!)!;
    if ((m[2] !== ' ') === checked) return text;
    lines[at] = `${m[1]}${checked ? 'x' : ' '}${m[3]}${m[4]}`;
    return lines.map((l, i) => l + eols[i]).join('');
  }
  const eol = eols.find((e) => e) ?? '\n';
  let last = -1;
  for (let i = 0; i < lines.length; i++) if (CHECK_LINE.test(lines[i]!)) last = i;
  if (last >= 0) {
    lines.splice(last + 1, 0, itemLine(id, checked));
    eols.splice(last + 1, 0, eols[last] || eol);
    if (!eols[last]) eols[last] = eol;
    return lines.map((l, i) => l + eols[i]).join('');
  }
  const body = text.replace(/(?:\r?\n)*$/, '');
  return `${body}${body ? `${eol}${eol}` : ''}## Checklist${eol}${itemLine(id, checked)}${eol}`;
}

/** A new idea's IDEA.md: the name, the pitch and every item, unchecked. */
export function newIdeaMd(name: string, pitch: string): string {
  return [`# ${name.trim()}`, '', pitch.trim() || '_No pitch yet._', '', '## Checklist', ...IDEA_ITEMS.map((s) => itemLine(s.id, false)), ''].join('\n');
}

/**
 * IDEA.md with its title set to `name` (a rename, rename.ts). The first `# ` heading's text is replaced (a trailing
 * "— idea" goes with it); a file without one gets `# <name>` and a blank line on top. Every other byte is kept.
 */
export function setIdeaName(text: string, name: string): string {
  const { lines, eols } = splitLines(text);
  const at = lines.findIndex((l) => HEADING.exec(l)?.[1] === '#');
  if (at >= 0) {
    lines[at] = `# ${name}`;
    return lines.map((l, i) => l + eols[i]).join('');
  }
  const eol = eols.find((e) => e) ?? '\n';
  return `# ${name}${eol}${eol}${text}`;
}
