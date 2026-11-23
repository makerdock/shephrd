// Rich agent UI in chat (json-render style). An agent message may carry fenced ```ui blocks whose JSON body is one
// `UiNode` or an array of them. Only the fixed catalog below is allowed. The server validates each block
// (server/src/rich-ui/) and attaches the result to `ChatMessage.rich`. The Mac app renders every node natively
// (mac/…/Models/RichUI.swift mirrors these types). Type-only, like the rest of this package.

/** Colour intent shared by several components. */
export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

/** One table / key-value cell. A `string[]` renders as chips. */
export type Cell = string | number | boolean | null | string[];

/**
 * How a column's (or a key-value item's) cells render.
 * `id`: monospace, truncated in the middle, full value copied on click.
 * `bool`: ✓ / ✗ (also accepts 't'/'f', 'true'/'false', 'yes'/'no').
 * `tags`: chips (a `string[]` or a postgres-style `'{a,b}'` string).
 */
export type ColumnKind = 'text' | 'mono' | 'id' | 'bool' | 'tags' | 'number' | 'date' | 'status';

/** A row's diff state, set by the server's `BeforeAfter` normalization (or by the agent on a plain table). */
export type RowMark = 'added' | 'removed' | 'changed';

/** A `StatusList` item's state. pending / unconfirmed render amber, warning amber/red, error red, done green. */
export type Status = 'done' | 'todo' | 'running' | 'pending' | 'unconfirmed' | 'warning' | 'error' | 'info' | 'skipped';

export interface TableColumn {
  key: string;
  label?: string;
  kind?: ColumnKind;
  align?: 'leading' | 'trailing';
}

export interface TableRow {
  cells: Record<string, Cell>;
  mark?: RowMark;
  /** Column keys highlighted in this row. */
  changed?: string[];
}

export interface TableProps {
  title?: string;
  columns: TableColumn[];
  rows: TableRow[];
  note?: string;
}

export interface KeyValueItem {
  key: string;
  value: Cell;
  kind?: ColumnKind;
  tone?: Tone;
}

export interface KeyValueProps {
  title?: string;
  items: KeyValueItem[];
}

/** One side of a `BeforeAfter`. Any mix of a table, key-value items and text. */
export interface Side {
  label?: string;
  note?: string;
  table?: TableProps;
  items?: KeyValueItem[];
  text?: string;
}

/**
 * The server fills `mark` / `changed` on `after.table.rows` by matching rows on `rowKey` (default: the first column
 * key) against `before.table.rows`. A new key is `added`; differing cells are `changed`. Before-only rows are
 * appended to `after.table.rows` as `removed`.
 */
export interface BeforeAfterProps {
  title?: string;
  rowKey?: string;
  before: Side;
  after: Side;
}

export interface StatProps {
  label: string;
  value: string | number;
  unit?: string;
  detail?: string;
  delta?: string;
  tone?: Tone;
}

export interface StatusItem {
  text: string;
  status: Status;
  detail?: string;
}

export interface StatusListProps {
  title?: string;
  items: StatusItem[];
}

export interface CalloutProps {
  tone: Tone;
  title?: string;
  /** Markdown. */
  text: string;
}

export interface CardProps {
  title?: string;
  subtitle?: string;
  tone?: Tone;
}

export type RowProps = Record<string, never>;

export interface CodeProps {
  code: string;
  /** `diff` colours +/- lines. */
  language?: string;
  title?: string;
  path?: string;
}

export interface MarkdownProps {
  text: string;
}

export interface PRRefProps {
  url: string;
  title?: string;
  state?: 'open' | 'draft' | 'merged' | 'closed';
  additions?: number;
  deletions?: number;
}

export interface SessionRefProps {
  name: string;
  branch?: string;
  tabId?: string;
  status?: string;
}

/** One catalog node, discriminated by `type`. Only `Card` and `Row` carry `children`. */
export type UiNode =
  | { type: 'Table'; props: TableProps }
  | { type: 'BeforeAfter'; props: BeforeAfterProps }
  | { type: 'KeyValue'; props: KeyValueProps }
  | { type: 'Stat'; props: StatProps }
  | { type: 'StatusList'; props: StatusListProps }
  | { type: 'Callout'; props: CalloutProps }
  | { type: 'Card'; props: CardProps; children: UiNode[] }
  | { type: 'Row'; props: RowProps; children: UiNode[] }
  | { type: 'Code'; props: CodeProps }
  | { type: 'Markdown'; props: MarkdownProps }
  | { type: 'PRRef'; props: PRRefProps }
  | { type: 'SessionRef'; props: SessionRefProps };

/**
 * Every catalog `type`. `Checklist` is accepted on input as an alias of `StatusList` and never sent.
 */
export type UiType = UiNode['type'];

/**
 * One piece of a message's text, in order. `ChatMessage.text` keeps the original full text; clients render `rich`
 * when present, else `text`.
 * - `markdown`: plain text between blocks.
 * - `ui`: a validated block. `source: 'auto'` = upgraded from markdown by the server.
 * - `invalid`: a ```ui block that failed validation; render `text` as a code block plus a faint `error` note.
 * - `pending`: an unterminated ```ui block at the end of a message still arriving.
 */
export type RichSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'ui'; nodes: UiNode[]; source: 'block' | 'auto' }
  | { kind: 'invalid'; text: string; error: string }
  | { kind: 'pending'; text: string };
