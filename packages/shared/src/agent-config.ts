/**
 * Which running Sessions are still on an older agent config (docs/plans/live-agent-config.md).
 *
 * `GET /api/agent-config` → `AgentConfigReport`. A Session's config is its harness (Claude, Codex, Devin): it is outdated
 * when its Lead agent runs on another harness than the primary one Settings → General → Agents names. Cloud Sessions are
 * left out (a box runs Claude Code only), as are Workers. Nothing moves unasked: `POST /api/agent-config/apply` moves the
 * ones it names, or every outdated one, through the Session migration queue; `POST /api/agent-config/cancel` takes a
 * queued one back. `PUT /api/agent-config/settings` sets `autoMoveSessions`.
 */

export type SessionConfigHarness = 'claude' | 'codex' | 'devin';

/** `outdated` waits for a click, `queued` for the Session to be idle, `switching` is moving now, `failed` stayed where it was. */
export type SessionConfigPhase = 'outdated' | 'queued' | 'switching' | 'failed';

export interface SessionConfigRow {
  /** The Session's tab id (`Orchestrator.id`). */
  id: string;
  workspaceId: string;
  /** Its tab label, as the sidebar shows it. */
  name: string;
  /** The harness it runs on now. */
  harness: SessionConfigHarness;
  phase: SessionConfigPhase;
  /** Mid-turn: a switch would wait for it to be idle. */
  busy: boolean;
  /** Why the last switch failed (`failed` only). */
  error: string | null;
}

export interface AgentConfigReport {
  /** The harness Sessions should be on: the primary. Null when it is one a Session can't be migrated to (OpenCode). */
  target: SessionConfigHarness | null;
  /** Move outdated Sessions as soon as each is idle, without a click. Off by default. */
  autoMoveSessions: boolean;
  /** Every Session not on `target`, failed first, then switching, queued, outdated; at most `AGENT_CONFIG_ROWS_MAX`. */
  sessions: SessionConfigRow[];
  /** How many Sessions are not on `target` (may exceed `sessions.length`). */
  total: number;
}

export const AGENT_CONFIG_ROWS_MAX = 500;

export interface AgentConfigApply {
  /** Session tab ids to move; absent moves every outdated and failed one. */
  sessionIds?: string[];
}
