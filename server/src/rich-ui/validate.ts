// Validates the JSON body of a ```ui block against the fixed catalog in packages/shared/src/rich-ui.ts and returns
// sanitized nodes. Nothing in here throws for bad agent input. Inside a valid tree, a node with an unknown `type` or
// unusable props becomes a `Markdown` node and its siblings still render. Only a root that is not a node or an array
// of nodes, or a block over the node budget, fails the whole block (`{ error }`), which the parser shows as `invalid`.
//
// Leniency, so an agent's near-miss still renders:
// - a node may put its props inline (`{ type: 'Stat', label, value }`) instead of under `props`;
// - a bare string node is a `Markdown` node;
// - wrong-typed optional props are dropped; a missing/unknown required enum gets its neutral default
//   (Callout `tone` → `neutral`, StatusList item `status` → `info`);
// - `Checklist` is normalized to `StatusList` (items may use `done`/`checked` booleans instead of `status`);
// - table columns may be plain strings, rows may be bare cell objects or arrays in column order, and columns are
//   derived from the first row when absent;
// - cells are coerced only where the column's `kind` says so: `bool` (t/f, true/false, yes/no, 1/0) and `tags`
//   (postgres-style `'{a,b}'`). Every other value is kept as is (non-Cell values are JSON-stringified).
import type {
  BeforeAfterProps,
  Cell,
  ColumnKind,
  KeyValueItem,
  RowMark,
  Side,
  Status,
  StatusItem,
  TableColumn,
  TableProps,
  TableRow,
  Tone,
  UiNode,
} from '@shephrd/shared';

export const LIMITS = {
  /** Max nesting depth; the root is depth 1. Deeper nodes become `Markdown` fallbacks. */
  depth: 6,
  /** Max nodes in one block. Over it the whole block is invalid. */
  nodes: 200,
  /** Max rows per table; the rest are cut and counted in the table's `note`. */
  rows: 500,
  /** Max columns per table; the rest are cut. */
  columns: 30,
  /** Max characters per string; longer strings are cut and end in `…`. */
  string: 4000,
  /** Max size of a block's JSON body in bytes (checked by the parser before `JSON.parse`). */
  blockBytes: 64 * 1024,
} as const;

const TONES: readonly Tone[] = ['neutral', 'info', 'success', 'warning', 'error'];
const KINDS: readonly ColumnKind[] = ['text', 'mono', 'id', 'bool', 'tags', 'number', 'date', 'status'];
const MARKS: readonly RowMark[] = ['added', 'removed', 'changed'];
const STATUSES: readonly Status[] = ['done', 'todo', 'running', 'pending', 'unconfirmed', 'warning', 'error', 'info', 'skipped'];
const PR_STATES = ['open', 'draft', 'merged', 'closed'] as const;

type Raw = Record<string, unknown>;

class BudgetExceeded extends Error {}

/** Walk state for one block: the node budget. */
interface Walk {
  count: number;
}

// ---- primitives ------------------------------------------------------------------------------------------

function isObject(v: unknown): v is Raw {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Cuts a string to `LIMITS.string` characters. */
export function clip(s: string): string {
  return s.length > LIMITS.string ? `${s.slice(0, LIMITS.string - 1)}…` : s;
}

/** A clipped string, or undefined for anything else. Numbers are accepted and stringified. */
function str(v: unknown): string | undefined {
  if (typeof v === 'string') return clip(v);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | undefined {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
}

/** Copies only the defined entries, so optional props are absent rather than `undefined` on the wire. */
function compact<T extends object>(o: T): T {
  const out: Raw = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

function dump(v: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(v, null, 2) ?? String(v);
  } catch {
    json = String(v);
  }
  return clip(json);
}

// ---- cells -----------------------------------------------------------------------------------------------

const TRUE_WORDS = new Set(['t', 'true', 'yes', 'y', '1']);
const FALSE_WORDS = new Set(['f', 'false', 'no', 'n', '0']);

/** Any JSON value as a `Cell`: Cells pass through (strings clipped), anything else is JSON-stringified. */
function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') return clip(v);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? clip(x) : dump(x)));
  return dump(v);
}

/** Coerces a cell for its kind: `bool` and `tags` only. Values that don't fit are left as they are. */
export function coerceCell(cell: Cell, kind: ColumnKind | undefined): Cell {
  if (kind === 'bool') {
    if (typeof cell === 'number' && (cell === 0 || cell === 1)) return cell === 1;
    if (typeof cell === 'string') {
      const w = cell.trim().toLowerCase();
      if (TRUE_WORDS.has(w)) return true;
      if (FALSE_WORDS.has(w)) return false;
    }
    return cell;
  }
  if (kind === 'tags' && typeof cell === 'string') {
    const m = /^\s*\{(.*)\}\s*$/s.exec(cell);
    if (!m) return cell;
    const inner = (m[1] ?? '').trim();
    if (inner === '') return [];
    return inner.split(',').map((t) => t.trim().replace(/^"(.*)"$/s, '$1'));
  }
  return cell;
}

/** Bool-ish words compared as booleans by `cellEqual` (not 1/0 or y/n, which are too often real values). */
const BOOL_WORDS: Record<string, boolean> = { t: true, true: true, yes: true, f: false, false: false, no: false };

/** A cell in one canonical spelling for comparison: bool-ish words → boolean, `'{a,b}'` → `['a','b']`. */
function canonical(cell: Cell | undefined): Cell {
  if (cell === undefined || cell === null) return null;
  if (typeof cell === 'string') {
    const w = cell.trim().toLowerCase();
    if (w in BOOL_WORDS) return BOOL_WORDS[w]!;
    return coerceCell(cell, 'tags');
  }
  return cell;
}

/**
 * Two cells hold the same value, compared normalized: `'t'` / `'true'` / `'yes'` / `true` are equal (and likewise
 * false), a postgres-style `'{a,b}'` equals `['a','b']` and `'{}'` equals `[]`. Arrays compare element by element.
 */
export function cellEqual(a: Cell | undefined, b: Cell | undefined): boolean {
  const x = canonical(a);
  const y = canonical(b);
  if (Array.isArray(x) || Array.isArray(y)) {
    return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => v === y[i]);
  }
  return x === y;
}

// ---- table -----------------------------------------------------------------------------------------------

function column(v: unknown): TableColumn | undefined {
  if (typeof v === 'string') return v.trim() ? { key: clip(v) } : undefined;
  if (!isObject(v)) return undefined;
  const key = str(v.key);
  if (!key) return undefined;
  return compact({
    key,
    label: str(v.label),
    kind: oneOf(v.kind, KINDS),
    align: oneOf(v.align, ['leading', 'trailing'] as const),
  });
}

function row(v: unknown, columns: TableColumn[]): TableRow | undefined {
  let rawCells: Raw;
  let rawRow: Raw = {};
  if (Array.isArray(v)) {
    rawCells = {};
    columns.forEach((c, i) => {
      rawCells[c.key] = v[i];
    });
  } else if (isObject(v)) {
    rawRow = v;
    rawCells = isObject(v.cells) ? v.cells : v;
  } else {
    return undefined;
  }
  const cells: Record<string, Cell> = {};
  for (const c of columns) {
    if (c.key in rawCells) cells[c.key] = coerceCell(toCell(rawCells[c.key]), c.kind);
  }
  const keys = new Set(columns.map((c) => c.key));
  const changed = Array.isArray(rawRow.changed)
    ? rawRow.changed.filter((k): k is string => typeof k === 'string' && keys.has(k))
    : undefined;
  return compact({ cells, mark: oneOf(rawRow.mark, MARKS), changed: changed?.length ? changed : undefined });
}

/** Sanitized `TableProps`, or undefined when there is nothing tabular (no rows array). */
export function tableProps(p: Raw): TableProps | undefined {
  if (!Array.isArray(p.rows)) return undefined;
  let columns: TableColumn[] = Array.isArray(p.columns)
    ? p.columns.map(column).filter((c): c is TableColumn => c !== undefined)
    : [];
  if (columns.length === 0) {
    // Derive columns from the first object row.
    const first = p.rows.find(isObject);
    const cells = first && isObject(first.cells) ? first.cells : first;
    if (cells) columns = Object.keys(cells).map((key) => ({ key: clip(key) }));
  }
  if (columns.length === 0) return undefined;
  // Duplicate keys would make cells ambiguous: keep the first.
  const seen = new Set<string>();
  columns = columns.filter((c) => (seen.has(c.key) ? false : (seen.add(c.key), true))).slice(0, LIMITS.columns);

  const total = p.rows.length;
  const rows = p.rows
    .slice(0, LIMITS.rows)
    .map((r) => row(r, columns))
    .filter((r): r is TableRow => r !== undefined);
  let note = str(p.note);
  if (total > LIMITS.rows) {
    const cut = `Showing the first ${LIMITS.rows} of ${total} rows.`;
    note = note ? `${note} ${cut}` : cut;
  }
  return compact({ title: str(p.title), columns, rows, note });
}

// ---- key-value, status -----------------------------------------------------------------------------------

function keyValueItems(v: unknown): KeyValueItem[] | undefined {
  // `{ a: 1, b: 2 }` is accepted as items in key order.
  const list: unknown[] | undefined = Array.isArray(v)
    ? v
    : isObject(v)
      ? Object.entries(v).map(([key, value]) => ({ key, value }))
      : undefined;
  if (!list) return undefined;
  return list
    .map((it): KeyValueItem | undefined => {
      if (!isObject(it)) return undefined;
      const key = str(it.key) ?? str(it.label);
      if (key === undefined) return undefined;
      const kind = oneOf(it.kind, KINDS);
      return compact({ key, value: coerceCell(toCell(it.value), kind), kind, tone: oneOf(it.tone, TONES) });
    })
    .filter((it): it is KeyValueItem => it !== undefined)
    .slice(0, LIMITS.rows);
}

function statusItem(it: unknown): StatusItem | undefined {
  if (typeof it === 'string') return { text: clip(it), status: 'todo' };
  if (!isObject(it)) return undefined;
  const text = str(it.text) ?? str(it.label) ?? str(it.title);
  if (text === undefined) return undefined;
  let status = oneOf(it.status, STATUSES);
  if (!status) {
    const done = typeof it.done === 'boolean' ? it.done : typeof it.checked === 'boolean' ? it.checked : undefined;
    status = done === undefined ? 'info' : done ? 'done' : 'todo';
  }
  return compact({ text, status, detail: str(it.detail) });
}

// ---- before / after --------------------------------------------------------------------------------------

function side(v: unknown): Side | undefined {
  if (!isObject(v)) return undefined;
  const table = isObject(v.table) ? tableProps(v.table) : undefined;
  return compact({
    label: str(v.label),
    note: str(v.note),
    table,
    items: keyValueItems(v.items),
    text: str(v.text),
  });
}

/** A cell as a map key for row matching. */
function rowKeyOf(cell: Cell | undefined): string {
  return JSON.stringify(cell ?? null);
}

/**
 * Fills `mark` / `changed` on `after.table.rows` by matching them to `before.table.rows` on `rowKey` (default: the
 * first column of the after table). A key that is new is `added`; a matched row with differing cells (compared
 * normalized, see `cellEqual`) is `changed`, with those column keys in `changed`; an identical row has no mark. Before
 * rows with no match are appended to the after table as `removed`. When the key column is missing from either table,
 * a row lacks the key, or a key repeats within a table, rows are matched by index instead. Marks the agent set on
 * after rows are replaced. Without both tables, returns its input. Never throws.
 */
export function normalizeBeforeAfter(props: BeforeAfterProps): BeforeAfterProps {
  const before = props.before.table;
  const after = props.after.table;
  if (!before || !after) return props;
  const columns = after.columns.map((c) => c.key);
  const diff = (old: TableRow, r: TableRow): TableRow => {
    const { mark: _mark, changed: _changed, ...rest } = r;
    const changed = columns.filter((c) => !cellEqual(old.cells[c], r.cells[c]));
    return changed.length ? { ...rest, mark: 'changed', changed } : rest;
  };
  const added = (r: TableRow): TableRow => {
    const { mark: _mark, changed: _changed, ...rest } = r;
    return { ...rest, mark: 'added' };
  };
  const removed = (r: TableRow): TableRow => ({ cells: r.cells, mark: 'removed' });

  const key = props.rowKey ?? after.columns[0]?.key;
  const keyed = (rows: TableRow[], table: TableProps): Map<string, TableRow> | undefined => {
    if (key === undefined || !table.columns.some((c) => c.key === key)) return undefined;
    const map = new Map<string, TableRow>();
    for (const r of rows) {
      if (!(key in r.cells)) return undefined;
      const k = rowKeyOf(canonical(r.cells[key]));
      if (map.has(k)) return undefined;
      map.set(k, r);
    }
    return map;
  };
  const beforeByKey = keyed(before.rows, before);
  const afterByKey = keyed(after.rows, after);

  let rows: TableRow[];
  if (key !== undefined && beforeByKey && afterByKey) {
    rows = after.rows.map((r) => {
      const old = beforeByKey.get(rowKeyOf(canonical(r.cells[key])));
      return old ? diff(old, r) : added(r);
    });
    for (const [k, r] of beforeByKey) if (!afterByKey.has(k)) rows.push(removed(r));
  } else {
    // No usable key: match by position.
    rows = after.rows.map((r, i) => {
      const old = before.rows[i];
      return old ? diff(old, r) : added(r);
    });
    for (const r of before.rows.slice(after.rows.length)) rows.push(removed(r));
  }
  return { ...props, after: { ...props.after, table: { ...after, rows: rows.slice(0, LIMITS.rows) } } };
}

// ---- nodes -----------------------------------------------------------------------------------------------

/** The `Markdown` node shown in place of something unusable: its `text` or `title`, else a fenced JSON dump. */
export function fallbackNode(raw: unknown, reason?: string): UiNode {
  const p = isObject(raw) ? (isObject(raw.props) ? raw.props : raw) : undefined;
  const text = (p && (str(p.text) ?? str(p.title))) ?? `\`\`\`json\n${dump(raw)}\n\`\`\``;
  return { type: 'Markdown', props: { text: reason ? clip(`${text}\n\n_${reason}_`) : text } };
}

function children(raw: Raw, depth: number, walk: Walk): UiNode[] {
  return Array.isArray(raw.children) ? raw.children.map((c) => node(c, depth + 1, walk)) : [];
}

/** One raw node at `depth` (root = 1). Always returns a node; counts it against the budget. */
function node(raw: unknown, depth: number, walk: Walk): UiNode {
  walk.count += 1;
  if (walk.count > LIMITS.nodes) throw new BudgetExceeded(`more than ${LIMITS.nodes} nodes`);
  if (typeof raw === 'string') return { type: 'Markdown', props: { text: clip(raw) } };
  if (depth > LIMITS.depth) return fallbackNode(raw, `nested deeper than ${LIMITS.depth} levels`);
  if (!isObject(raw) || typeof raw.type !== 'string') return fallbackNode(raw);
  const p: Raw = isObject(raw.props) ? raw.props : raw;
  const out = typed(raw.type, p, raw, depth, walk);
  return out ?? fallbackNode(raw);
}

function typed(type: string, p: Raw, raw: Raw, depth: number, walk: Walk): UiNode | undefined {
  switch (type) {
    case 'Table': {
      const props = tableProps(p);
      return props && { type, props };
    }
    case 'BeforeAfter': {
      const before = side(p.before);
      const after = side(p.after);
      if (!before || !after) return undefined;
      const props = normalizeBeforeAfter(
        compact({ title: str(p.title), rowKey: str(p.rowKey), before, after }),
      );
      return { type, props };
    }
    case 'KeyValue': {
      const items = keyValueItems(p.items);
      return items && { type, props: compact({ title: str(p.title), items }) };
    }
    case 'Stat': {
      const label = str(p.label);
      const value = typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : str(p.value) ?? (typeof p.value === 'boolean' ? String(p.value) : undefined);
      if (label === undefined || value === undefined) return undefined;
      return {
        type,
        props: compact({ label, value, unit: str(p.unit), detail: str(p.detail), delta: str(p.delta), tone: oneOf(p.tone, TONES) }),
      };
    }
    case 'StatusList':
    case 'Checklist': {
      if (!Array.isArray(p.items)) return undefined;
      const items = p.items.map(statusItem).filter((it): it is StatusItem => it !== undefined).slice(0, LIMITS.rows);
      return { type: 'StatusList', props: compact({ title: str(p.title), items }) };
    }
    case 'Callout': {
      const text = str(p.text);
      if (text === undefined) return undefined;
      return { type, props: compact({ tone: oneOf(p.tone, TONES) ?? 'neutral', title: str(p.title), text }) };
    }
    case 'Card':
      return {
        type,
        props: compact({ title: str(p.title), subtitle: str(p.subtitle), tone: oneOf(p.tone, TONES) }),
        children: children(raw, depth, walk),
      };
    case 'Row':
      return { type, props: {}, children: children(raw, depth, walk) };
    case 'Code': {
      const code = str(p.code);
      if (code === undefined) return undefined;
      return { type, props: compact({ code, language: str(p.language), title: str(p.title), path: str(p.path) }) };
    }
    case 'Markdown': {
      const text = str(p.text);
      return text === undefined ? undefined : { type, props: { text } };
    }
    case 'PRRef': {
      const url = str(p.url);
      if (url === undefined) return undefined;
      return {
        type,
        props: compact({
          url,
          title: str(p.title),
          state: oneOf(p.state, PR_STATES),
          additions: num(p.additions),
          deletions: num(p.deletions),
        }),
      };
    }
    case 'SessionRef': {
      const name = str(p.name);
      if (name === undefined) return undefined;
      return { type, props: compact({ name, branch: str(p.branch), tabId: str(p.tabId), status: str(p.status) }) };
    }
    default:
      return undefined;
  }
}

/**
 * Validates one raw node (root depth 1) on its own budget. Never throws for bad input: unknown types and bad props
 * come back as `Markdown` fallbacks. Throws only past the node budget; use `validateBlock` for whole blocks.
 */
export function validateNode(raw: unknown): UiNode {
  return node(raw, 1, { count: 0 });
}

/**
 * A parsed ```ui block body: one node or an array of nodes. `{ error }` when the root is neither (or is an empty
 * array) or the block has more than `LIMITS.nodes` nodes.
 */
export function validateBlock(raw: unknown): { nodes: UiNode[] } | { error: string } {
  const list = Array.isArray(raw) ? raw : isObject(raw) ? [raw] : undefined;
  if (!list) return { error: 'the block must be a UI node or an array of UI nodes' };
  if (list.length === 0) return { error: 'the block is an empty array' };
  const walk: Walk = { count: 0 };
  try {
    return { nodes: list.map((n) => node(n, 1, walk)) };
  } catch (e) {
    if (e instanceof BudgetExceeded) return { error: `the block has ${e.message}` };
    throw e;
  }
}
