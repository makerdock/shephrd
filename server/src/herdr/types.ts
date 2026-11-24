// Subset of herdr's `session.snapshot` payload (protocol 19) that shephrd relies on.
// Full schema: `herdr api schema --json`.

import type { AgentStatus } from '@shephrd/shared';

export interface HerdrWorktreeInfo {
  checkout_path: string;
  is_linked_worktree: boolean;
  repo_key: string;
  repo_name: string;
  repo_root: string;
}

export interface HerdrWorkspace {
  workspace_id: string;
  label: string;
  number: number;
  agent_status: AgentStatus;
  tab_count: number;
  pane_count: number;
  worktree?: HerdrWorktreeInfo | null;
}

export interface HerdrTab {
  tab_id: string;
  workspace_id: string;
  label: string;
  number: number;
  agent_status: AgentStatus;
  pane_count: number;
}

/**
 * Free-form string tokens written onto a pane. Spawners stamp `fleet_parent` (the spawner's own
 * pane id, which may not be the Orchestrator's lead pane) and `fleet_role` (`planner` | `task`); see docs/adr/0001.
 */
export type HerdrTokens = Record<string, string>;

export interface HerdrPane {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  cwd: string;
  agent_status: AgentStatus;
  tokens?: HerdrTokens | null;
  /** Bumped by herdr when the pane's state changes (the screen cache's change signal; not every output line). */
  revision?: number;
}

export interface HerdrRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Pane geometry of one tab, in terminal cells. */
export interface HerdrLayout {
  workspace_id: string;
  tab_id: string;
  zoomed: boolean;
  panes: { pane_id: string; rect: HerdrRect }[];
}

export interface HerdrAgent {
  /**
   * The agent kind (claude, codex, ...). herdr sends it as `string | null` and leaves it out while a tab is still
   * starting; `normalizeSnapshot` fills that in as `UNKNOWN_AGENT_KIND`, so past the client it is always a string.
   */
  agent: string;
  agent_session?: { agent: string; kind: 'id' | 'path'; source: string; value: string } | null;
  agent_status: AgentStatus;
  cwd: string;
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  terminal_title_stripped?: string;
  /** Bumped on each agent state change (the screen cache's change signal). */
  state_change_seq?: number;
  tokens?: HerdrTokens | null;
  /** Name set with `herdr agent rename`; null or absent when unnamed. */
  name?: string | null;
}

/** An agent as herdr sends it, before `normalizeSnapshot`: `agent` may be absent or null. */
export type RawHerdrAgent = Omit<HerdrAgent, 'agent'> & { agent?: string | null };

/** A snapshot as herdr sends it, before `normalizeSnapshot`. */
export type RawHerdrSnapshot = Omit<HerdrSnapshot, 'agents'> & { agents: RawHerdrAgent[] };

export interface HerdrSnapshot {
  version: string;
  protocol: number;
  workspaces: HerdrWorkspace[];
  tabs: HerdrTab[];
  panes: HerdrPane[];
  layouts: HerdrLayout[];
  agents: HerdrAgent[];
}
