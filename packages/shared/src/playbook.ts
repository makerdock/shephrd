// The Workspace agent's playbook: how the user wants it to work, as markdown the user (Mac app) and the agent (MCP
// tools) can edit. A global playbook, plus an optional per-Workspace override layered on top. The hard safety rules are
// not here: they live in the server's code and the playbook can never override them (server/src/playbook/).

export type PlaybookScope = 'global' | 'workspace';

/** What one edit did. `undo` is only ever recorded by `POST /api/playbook/undo`, never sent in a `PlaybookEdit`. */
export type PlaybookOp = 'replace' | 'set-section' | 'append-rule' | 'remove-rule' | 'reset' | 'undo';

/** One recorded edit of a playbook file (`<dataDir>/playbook/history.jsonl`). */
export interface PlaybookChange {
  /** `pbc_` + 8 hex. */
  id: string;
  /** ms epoch. */
  at: number;
  scope: PlaybookScope;
  /** The Workspace whose override changed; null for the global playbook. */
  workspaceId: string | null;
  op: PlaybookOp;
  /** Heading text (without `## `) for set-section / append-rule / remove-rule. */
  section: string | null;
  /** The rule text for append-rule / remove-rule. */
  rule: string | null;
  reason: string;
  by: 'user' | 'agent';
  /** Full file text before; null when the file did not exist (e.g. no workspace override yet). */
  before: string | null;
  /** Full file text after; null when the file was removed. */
  after: string | null;
  /** Id of the `undo` change that reverted this one. */
  undoneBy: string | null;
}

/** `GET /api/playbook?workspaceId=`: the playbook as one Workspace's agent sees it, with its history. */
export interface PlaybookView {
  workspaceId: string | null;
  /** The global playbook text. */
  global: string;
  /** This Workspace's override text; null when it has none. */
  workspace: string | null;
  /** What the agent sees in its "User playbook" section: global, then the override layered on top. */
  effective: string;
  /** The built-in default, for Reset and diffs. */
  defaultText: string;
  /** Newest first, at most 50: global changes plus this Workspace's. */
  history: PlaybookChange[];
}

/** `PUT /api/playbook`: one edit of the global playbook or of a Workspace's override. */
export interface PlaybookEdit {
  scope: PlaybookScope;
  /** Required when `scope` is `workspace`. */
  workspaceId?: string | null;
  op: Exclude<PlaybookOp, 'undo'>;
  /** `replace`: the whole file. */
  text?: string;
  /** set-section / append-rule / remove-rule: the heading, without `## `. */
  section?: string;
  /** `set-section`: the section's new body. */
  body?: string;
  /** append-rule / remove-rule: the bullet's text, without `- `. */
  rule?: string;
  /** Why; required, non-empty. */
  reason: string;
  /** Default `user`. */
  by?: 'user' | 'agent';
}

/** What `PUT /api/playbook` and `POST /api/playbook/undo` return. */
export interface PlaybookEditResult {
  view: PlaybookView;
  /** Null when the edit changed nothing (no history entry is recorded). */
  change: PlaybookChange | null;
  /** On an agent's set-section / replace: the bullets that disappeared, so it can tell the user. */
  removed?: string[];
}
