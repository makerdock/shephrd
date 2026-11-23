// Markdown auto-upgrade (`source: 'auto'`): agents that were not prompted for ```ui blocks still write GFM pipe
// tables, and sometimes a "Before" / "After" pair of them. This turns those into `Table` / `BeforeAfter` nodes, run
// through the same validator as a ```ui block (so cells are coerced and the before/after diff is filled the same way).
//
// Conservative by design: anything that is not clearly a table stays markdown, nothing inside a fenced code block is
// touched, and every line that is not consumed by an upgraded node survives in a markdown segment. Pure and
// deterministic: the same text always gives the same segments.
import type { RichSegment, UiNode } from '@shephrd/shared';
import { validateNode } from './validate.ts';

/** Any opening or closing fence (``` or ~~~), up to 3 spaces of indent. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A GFM delimiter row: cells of `-` with optional alignment colons, at least one pipe. */
const DELIM_CELL = /^:?-+:?$/;
/** Quick test for "this text may hold a GFM table": a delimiter row with a pipe after its first cell. */
export const TABLE_HINT = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|/m;

type Align = 'leading' | 'trailing' | undefined;

interface MdTable {
  header: string[];
  aligns: Align[];
  rows: string[][];
}

type Item = { t: 'line'; text: string; code: boolean } | { t: 'table'; table: MdTable; lines: string[] };

// ---- table parsing ---------------------------------------------------------------------------------------

/** Splits a pipe row into trimmed cells: unescaped `|` separates, outer pipes are optional, `\|` becomes `|`. */
function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/** A row-ish line: has a pipe, is not indented as code (≤ 3 spaces) and is not a blockquote or list item. */
function isRowLine(line: string): boolean {
  return line.includes('|') && /^ {0,3}\S/.test(line) && !/^\s*(?:>|[-*+]\s|\d+[.)]\s)/.test(line);
}

/** The delimiter row's alignments, or undefined when `line` is not a delimiter row for `count` columns. */
function delimiter(line: string, count: number): Align[] | undefined {
  if (!line.includes('|') || !/^ {0,3}\S/.test(line)) return undefined;
  const cells = splitRow(line);
  if (cells.length !== count || !cells.every((c) => DELIM_CELL.test(c))) return undefined;
  return cells.map((c) => (c.endsWith(':') && !c.startsWith(':') ? 'trailing' : c.startsWith(':') && !c.endsWith(':') ? 'leading' : undefined));
}

/** Inline markdown that has no meaning in a plain cell: bold/italic markers, code ticks, strikethrough. */
function plain(cell: string): string {
  return cell
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`+([^`]*?)`+/g, '$1')
    .replace(/(^|[^\w*])\*(\S(?:.*?\S)?)\*(?![\w*])/g, '$1$2')
    .trim();
}

/** Lines → items, with each GFM table (header + delimiter + ≥ 1 body row, outside fences) as one item. */
function scan(lines: string[]): Item[] {
  const items: Item[] = [];
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = undefined;
      items.push({ t: 'line', text: line, code: true });
      continue;
    }
    const open = FENCE.exec(line);
    if (open) {
      fence = open[1]!;
      items.push({ t: 'line', text: line, code: true });
      continue;
    }
    const next = lines[i + 1];
    if (isRowLine(line) && next !== undefined) {
      const header = splitRow(line);
      const aligns = delimiter(next, header.length);
      if (aligns) {
        let j = i + 2;
        const rows: string[][] = [];
        while (j < lines.length && lines[j]!.trim() !== '' && isRowLine(lines[j]!)) {
          const cells = splitRow(lines[j]!);
          // GFM: extra cells are dropped, missing ones are empty.
          rows.push(header.map((_, k) => cells[k] ?? ''));
          j++;
        }
        if (rows.length > 0) {
          items.push({ t: 'table', table: { header, aligns, rows }, lines: lines.slice(i, j) });
          i = j - 1;
          continue;
        }
      }
    }
    items.push({ t: 'line', text: line, code: false });
  }
  return items;
}

// ---- kind inference --------------------------------------------------------------------------------------

const BOOLISH = new Set(['t', 'f', 'true', 'false', 'yes', 'no', '✓', '✗', '✔', '✘']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^(?=.*[a-f])[0-9a-f]{8,}$/i;
const TRUNCATED_ID = /^[0-9a-f][0-9a-f-]{3,}(?:…|\.\.\.)$/i;
const NUMBER = /^[-+]?\d+(?:\.\d+)?$/;

type Kind = 'id' | 'bool' | 'tags' | 'number' | 'text';

function inferKind(values: string[]): Kind {
  const vs = values.filter((v) => v !== '');
  if (vs.length === 0) return 'text';
  if (vs.every((v) => BOOLISH.has(v.toLowerCase()))) return 'bool';
  if (vs.every((v) => NUMBER.test(v))) return 'number';
  if (vs.every((v) => UUID.test(v) || HEX.test(v) || TRUNCATED_ID.test(v))) return 'id';
  if (vs.every((v) => /^\{.*\}$/.test(v))) return 'tags';
  return 'text';
}

function cellValue(v: string, kind: Kind): unknown {
  if (v === '') return null;
  if (kind === 'number') return Number(v);
  if (kind === 'bool') {
    if (v === '✓' || v === '✔') return true;
    if (v === '✗' || v === '✘') return false;
  }
  return v; // `validateNode` coerces bool words and `{a,b}` tags.
}

/** Column keys from header labels: plain text, unique, never empty. */
function keys(header: string[]): string[] {
  const seen = new Set<string>();
  return header.map((h, i) => {
    let k = plain(h) || `col${i + 1}`;
    for (let n = 2; seen.has(k); n++) k = `${plain(h) || `col${i + 1}`}_${n}`;
    seen.add(k);
    return k;
  });
}

/**
 * Raw `TableProps` for one or more markdown tables. Column kinds are inferred over the values of every given table
 * that has that column, so a before/after pair gets the same kinds on both sides.
 */
function rawTables(tables: MdTable[]): Record<string, unknown>[] {
  const keyed = tables.map((t) => keys(t.header));
  const values = new Map<string, string[]>();
  tables.forEach((t, ti) => {
    keyed[ti]!.forEach((k, ci) => {
      const list = values.get(k) ?? [];
      for (const r of t.rows) list.push(plain(r[ci] ?? ''));
      values.set(k, list);
    });
  });
  const kinds = new Map([...values].map(([k, vs]) => [k, inferKind(vs)]));
  return tables.map((t, ti) => {
    const ks = keyed[ti]!;
    const columns = ks.map((key, ci) => {
      const kind = kinds.get(key)!;
      const align = t.aligns[ci] ?? (kind === 'number' ? 'trailing' : undefined);
      const col: Record<string, unknown> = { key };
      if (kind !== 'text') col.kind = kind;
      if (align) col.align = align;
      return col;
    });
    const rows = t.rows.map((r) => {
      const cells: Record<string, unknown> = {};
      ks.forEach((key, ci) => {
        cells[key] = cellValue(plain(r[ci] ?? ''), kinds.get(key)!);
      });
      return { cells };
    });
    return { columns, rows };
  });
}

// ---- before / after --------------------------------------------------------------------------------------

/**
 * A "Before" / "After" label line: optional heading marks, optional bold, optional colon, and optionally a
 * parenthesized or post-colon note. Returns the label and note, or undefined when the line is something else
 * (e.g. "Before you run this, …").
 */
function label(line: string, word: 'Before' | 'After'): { label: string; note?: string } | undefined {
  const s = line.trim().replace(/^#{1,6}\s+/, '');
  const m = new RegExp(`^(\\*\\*|__)?(${word})\\s*(:)?\\s*\\1\\s*(:)?\\s*(.*)$`, 'i').exec(s);
  if (!m) return undefined;
  const rest = m[5]!.trim();
  if (rest === '') return { label: m[2]! };
  const paren = /^\((.+)\)\s*:?$/.exec(rest);
  const note = paren ? paren[1]!.trim() : m[3] || m[4] ? rest : undefined;
  if (!note || note.length > 200) return undefined;
  return { label: m[2]!, note: note.charAt(0).toUpperCase() + note.slice(1) };
}

function nextNonBlank(items: Item[], i: number): number {
  let j = i;
  while (j < items.length) {
    const it = items[j]!;
    if (it.t === 'table' || it.code || it.text.trim() !== '') return j;
    j++;
  }
  return j;
}

/** A Before/After pattern starting at item `i`: the BeforeAfter node and the index after it, or undefined. */
function beforeAfter(items: Item[], i: number): { node: UiNode; end: number } | undefined {
  const b = items[i]!;
  if (b.t !== 'line' || b.code) return undefined;
  const bl = label(b.text, 'Before');
  if (!bl) return undefined;
  const t1i = nextNonBlank(items, i + 1);
  const t1 = items[t1i];
  if (t1?.t !== 'table') return undefined;
  let ai = nextNonBlank(items, t1i + 1);
  let note = bl.note;
  let a = items[ai];
  if (a?.t === 'line' && !a.code && !label(a.text, 'After')) {
    // One short note line between the before table and the After label.
    if (note || a.text.trim().length > 200 || /^\s*(?:#|[-*+]\s|\d+[.)]\s|>)/.test(a.text)) return undefined;
    note = a.text.trim();
    ai = nextNonBlank(items, ai + 1);
    a = items[ai];
  }
  if (a?.t !== 'line' || a.code) return undefined;
  const al = label(a.text, 'After');
  if (!al) return undefined;
  const t2i = nextNonBlank(items, ai + 1);
  const t2 = items[t2i];
  if (t2?.t !== 'table') return undefined;

  const [before, after] = rawTables([t1.table, t2.table]);
  const side = (lbl: { label: string; note?: string }, table: unknown, n?: string) => {
    const s: Record<string, unknown> = { label: lbl.label, table };
    if (n) s.note = n;
    return s;
  };
  const node = validateNode({
    type: 'BeforeAfter',
    props: { before: side(bl, before, note), after: side(al, after, al.note) },
  });
  if (node.type !== 'BeforeAfter') return undefined;
  return { node, end: t2i + 1 };
}

// ---- entry -----------------------------------------------------------------------------------------------

/** Drops leading and trailing blank lines (not other whitespace: indentation can matter in markdown). */
function trimBlankLines(s: string): string {
  return s.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '');
}

/**
 * One markdown segment's text as segments: GFM tables become `Table` ui segments, a Before/After pair of tables
 * becomes one `BeforeAfter`, everything else stays markdown. Adjacent upgraded nodes share one ui segment.
 */
export function upgradeText(text: string): RichSegment[] {
  if (!TABLE_HINT.test(text)) return [{ kind: 'markdown', text }];
  const items = scan(text.split(/\r?\n/));
  if (!items.some((it) => it.t === 'table')) return [{ kind: 'markdown', text }];

  const out: RichSegment[] = [];
  let prose: string[] = [];
  const flush = () => {
    const md = trimBlankLines(prose.join('\n'));
    prose = [];
    if (md.trim() !== '') out.push({ kind: 'markdown', text: md });
  };
  const emit = (node: UiNode) => {
    flush();
    const last = out.at(-1);
    if (last?.kind === 'ui' && last.source === 'auto') last.nodes.push(node);
    else out.push({ kind: 'ui', nodes: [node], source: 'auto' });
  };

  for (let i = 0; i < items.length; i++) {
    const ba = beforeAfter(items, i);
    if (ba) {
      emit(ba.node);
      i = ba.end - 1;
      continue;
    }
    const it = items[i]!;
    if (it.t === 'line') {
      prose.push(it.text);
      continue;
    }
    const node = validateNode({ type: 'Table', props: rawTables([it.table])[0] });
    if (node.type === 'Table') emit(node);
    else prose.push(...it.lines);
  }
  flush();
  return out;
}

/** `upgradeText` over every markdown segment; other segments pass through. */
export function upgradeSegments(segments: RichSegment[]): RichSegment[] {
  return segments.flatMap((s) => (s.kind === 'markdown' ? upgradeText(s.text) : [s]));
}
