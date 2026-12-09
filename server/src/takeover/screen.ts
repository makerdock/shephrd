import type { TakeoverCursor } from '@shephrd/shared';

/** The biggest grid a frame may carry: a runaway source can't make the app lay out a million cells. */
export const MAX_COLS = 400;
export const MAX_ROWS = 200;

export interface Screen {
  cols: number;
  rows: number;
  cursor: TakeoverCursor;
  lines: string[];
}

/** One escape sequence or control byte: SGR (`ESC [ … m`, digits, `;` and `:` only) is kept, everything else matched here goes. */
const TOKEN = /\u001b\[([0-9;:]*)m|\u001b\[[0-?]*[ -/]*[@-~]|\u001b\[[0-?]*[ -/]*$|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[P^_X][^\u001b]*(?:\u001b\\)?|\u001b[ -/]*[0-~]?|[\u0000-\u0008\u000a-\u001f\u007f-\u009f]/g;

/** A cell string is wide when it is a CJK or emoji code point: it takes two columns. Good enough for fitting, not for layout. */
const wide = (cp: number) =>
  (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd);
const zeroWidth = (cp: number) => (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200b;

/**
 * One terminal row for the app: text and SGR styling only. Every other escape sequence (cursor moves, OSC titles and
 * hyperlinks, mode switches, DCS) and every control byte is dropped, so a row can't do anything but show characters.
 * Cut to `cols` cells (a reset is added when it cuts inside a styled run). Pure.
 */
export function sanitizeLine(raw: string, cols = MAX_COLS): string {
  let out = '';
  let cells = 0;
  let styled = false;
  let last = 0;
  const text = (s: string) => {
    for (const ch of s) {
      const cp = ch.codePointAt(0)!;
      const w = zeroWidth(cp) ? 0 : wide(cp) ? 2 : 1;
      if (cells + w > cols) return false;
      cells += w;
      out += ch;
    }
    return true;
  };
  for (const m of raw.matchAll(TOKEN)) {
    if (!text(raw.slice(last, m.index))) return styled ? out + '\u001b[0m' : out;
    last = m.index + m[0].length;
    if (m[1] !== undefined) {
      out += m[0];
      styled = !/^(0?)$/.test(m[1]);
    }
  }
  const rest = text(raw.slice(last));
  return styled && (!rest || out.includes('\u001b[')) ? out + '\u001b[0m' : out;
}

/** A frame from the terminal's text (rows separated by newlines): at most `MAX_ROWS` × `MAX_COLS`, trailing blank rows kept as the grid says. */
export function toScreen(text: string, size: { cols?: number; rows?: number } = {}, cursor?: Partial<TakeoverCursor>): Screen {
  let rows = text.replace(/\r\n?/g, '\n').split('\n');
  if (rows.length > 1 && rows[rows.length - 1] === '') rows.pop();
  if (size.rows && size.rows > 0) {
    // The pane is `size.rows` tall: the last rows are what is on screen.
    if (rows.length > size.rows) rows = rows.slice(rows.length - size.rows);
    while (rows.length < size.rows) rows.push('');
  }
  if (rows.length > MAX_ROWS) rows = rows.slice(rows.length - MAX_ROWS);
  const cap = Math.min(size.cols && size.cols > 0 ? size.cols : MAX_COLS, MAX_COLS);
  const lines = rows.map((r) => sanitizeLine(r, cap));
  const widest = lines.reduce((n, l) => Math.max(n, plainWidth(l)), 0);
  const cols = size.cols && size.cols > 0 ? cap : Math.max(widest, 1);
  const cy = Math.min(Math.max(Math.trunc(cursor?.y ?? 0), 0), lines.length - 1);
  const cx = Math.min(Math.max(Math.trunc(cursor?.x ?? 0), 0), cols);
  return { cols, rows: lines.length, cursor: { x: cx, y: cy, visible: cursor?.visible ?? false }, lines };
}

/** Columns a sanitized row takes (SGR removed). */
export function plainWidth(line: string): number {
  let n = 0;
  for (const ch of line.replace(/\u001b\[[0-9;:]*m/g, '')) n += zeroWidth(ch.codePointAt(0)!) ? 0 : wide(ch.codePointAt(0)!) ? 2 : 1;
  return n;
}
