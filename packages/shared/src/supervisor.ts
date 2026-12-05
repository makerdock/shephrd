/**
 * The Supervisor: one agent above every Workspace agent (docs/API.md "Supervisor"). Its wire shapes live here only;
 * Swift mirrors: `mac/…/Models/Supervisor.swift` (compiled into the phone too).
 *
 * `GET /supervisor` answers a `SupervisorResponse`, which is the Workspace agent's `GET /workspaces/:id/agent`
 * (`{agent, paneId, content}`, same `ChannelContent` paging) plus the Supervisor's `state` and `settings`. Its chat
 * streams the same way the Workspace agent's does: SSE `messages` for pane `agent:supervisor`, and the new
 * `supervisor` event (`SupervisorEvent`, part of `ShephrdEvent`) for its status.
 */
import type { ChannelContent } from './index.ts';
import type { WorkspaceAgentState } from './shephrd.ts';

/** The pseudo-workspace id the Supervisor's Needs-you cards group under, and `WorkspaceAgentState.workspaceId` of its agent. */
export const SUPERVISOR_ID = 'supervisor';

/** The Supervisor's chat pane id, as `GET /supervisor` returns it (`agent:<id>`, like a Workspace agent's). */
export const SUPERVISOR_PANE_ID = `agent:${SUPERVISOR_ID}`;

/** `on`: acts through its tools. `read-only`: reads and answers, writes nothing. `off`: not running. */
export type SupervisorMode = 'on' | 'read-only' | 'off';

/** The rate limits on what the Supervisor may do. */
export interface SupervisorCaps {
  /** Instructions to Workspace agents (or new Workspaces) in one turn. */
  perTurn: number;
  /** Instructions to one Workspace's agent in an hour. */
  perWorkspacePerHour: number;
  /** Instructions to one Workspace's agent still unanswered before it stops sending more. */
  unansweredPerWorkspace: number;
  /** Turns it may start in a day. */
  turnsPerDay: number;
}

export interface SupervisorSettings {
  mode: SupervisorMode;
  caps: SupervisorCaps;
  /** A turn the phone starts may use the write tools (default true). False: it runs read-only. Mac-only to change; the phone reads it as `PhoneSettings.supervisorWrites`. */
  phoneWrites: boolean;
}

export const SUPERVISOR_DEFAULT_SETTINGS: SupervisorSettings = {
  mode: 'on',
  caps: { perTurn: 5, perWorkspacePerHour: 6, unansweredPerWorkspace: 1, turnsPerDay: 60 },
  phoneWrites: true,
};

/** What the Supervisor has done lately, against its caps. */
export interface SupervisorState {
  /** Turns started since `dayStartedAt`. */
  turnsToday: number;
  /** Start of the day `turnsToday` counts from (ms). */
  dayStartedAt: number;
  /** Instructions sent to each Workspace's agent that it hasn't answered yet, by workspace id (absent = 0). */
  unanswered: Record<string, number>;
  /** When its last turn started (ms); null before the first. */
  lastTurnAt: number | null;
}

/** `GET /supervisor`: the Workspace agent's `{agent, paneId, content}` plus `state` and `settings`. */
export interface SupervisorResponse {
  /** `workspaceId` is `SUPERVISOR_ID`. */
  agent: WorkspaceAgentState;
  paneId: typeof SUPERVISOR_PANE_ID;
  content: ChannelContent;
  state: SupervisorState;
  settings: SupervisorSettings;
}

/** SSE `supervisor` (in `ShephrdEvent`): its status or state changed. Its chat messages come on `messages` for `paneId`. */
export interface SupervisorEvent {
  type: 'supervisor';
  agent: WorkspaceAgentState;
  state: SupervisorState;
}
