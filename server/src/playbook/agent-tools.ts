import type { PlaybookChange, PlaybookOp, PlaybookScope } from '@shephrd/shared';
import { PlaybookError, editPlaybook, readPlaybookView, undoPlaybookChange } from './store.ts';

/**
 * The Workspace agent's own playbook tools (`read_playbook` / `update_playbook`), shared by both agent paths: the
 * server's SDK agent (`workspace-agent/agent.ts` `tools()`) and a tab-based Workspace agent through the plugin MCP
 * (`http/mcp-routes.ts` → `plugins/claude-code/mcp/shephrd-mcp.mjs`). Both go through P1's store, so history, undo and
 * the `playbook` SSE event behave exactly as for the user's edits. The agent never gets `replace` or `reset`: those
 * rewrite the whole file and are the user's (Mac app).
 */

/** How many recent changes `read_playbook` shows. */
export const AGENT_HISTORY_LIMIT = 10;

/** The ops the agent may use. */
export const AGENT_PLAYBOOK_OPS = ['set-section', 'append-rule', 'remove-rule', 'undo'] as const;
export type AgentPlaybookOp = (typeof AGENT_PLAYBOOK_OPS)[number];

export interface AgentPlaybookUpdate {
  op: string;
  /** Default `global`: most stated preferences are about the user, not the repo. */
  scope?: PlaybookScope;
  section?: string;
  body?: string;
  rule?: string;
  /** `undo`: the change to revert (from `read_playbook`). */
  changeId?: string;
  /** The user's words (quoted or paraphrased). Required for every op but `undo`. */
  reason?: string;
}

export interface AgentPlaybookUpdateResult {
  /** Null when the edit changed nothing (e.g. the rule was already there): nothing was recorded. */
  changeId: string | null;
  op: PlaybookOp;
  scope: PlaybookScope;
  section: string | null;
  rule: string | null;
  /** Bullets that disappeared, so the agent can tell the user (and mention undo). */
  removed: string[];
  note: string;
}

/** One change as the agent sees it: no full before/after texts. */
export interface AgentPlaybookChange {
  id: string;
  at: string;
  op: PlaybookOp;
  scope: PlaybookScope;
  section: string | null;
  rule: string | null;
  reason: string;
  by: 'user' | 'agent';
  undone: boolean;
}

export interface AgentPlaybookRead {
  scope: PlaybookScope | 'effective';
  /** What the agent follows: global, then this Workspace's override. With scope `global`, the global text alone. */
  effective: string;
  global: string;
  /** This Workspace's override; null when it has none (and with scope `global`). */
  workspace: string | null;
  /** Newest first. */
  recentChanges: AgentPlaybookChange[];
}

const BULLET = /^\s*[-*]\s+(.*)$/;
const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const bullets = (text: string | null) =>
  (text ?? '')
    .split('\n')
    .map((l) => BULLET.exec(l)?.[1]?.trim())
    .filter((b): b is string => !!b);

/** Bullets in `before` that are gone from `after`. */
function vanished(before: string | null, after: string | null): string[] {
  const kept = new Set(bullets(after).map(norm));
  return bullets(before).filter((b) => !kept.has(norm(b)));
}

function brief(c: PlaybookChange): AgentPlaybookChange {
  return {
    id: c.id,
    at: new Date(c.at).toISOString(),
    op: c.op,
    scope: c.scope,
    section: c.section,
    rule: c.rule,
    reason: c.reason,
    by: c.by,
    undone: !!c.undoneBy,
  };
}

/** `read_playbook`: the effective playbook, the global and this Workspace's texts, and the last few changes. */
export function agentReadPlaybook(workspaceId: string | null, scope?: PlaybookScope): AgentPlaybookRead {
  if (scope !== undefined && scope !== 'global' && scope !== 'workspace') throw new PlaybookError(400, 'scope must be "global" or "workspace".');
  const globalOnly = scope === 'global' || !workspaceId;
  const view = readPlaybookView(globalOnly ? null : workspaceId);
  return {
    scope: scope ?? 'effective',
    effective: view.effective,
    global: view.global,
    workspace: view.workspace,
    recentChanges: view.history.slice(0, AGENT_HISTORY_LIMIT).map(brief),
  };
}

/**
 * `update_playbook`: one edit by the agent (`by: 'agent'`) of the global playbook or this Workspace's override, or an
 * undo of a change it can see. Throws `PlaybookError` on a bad request; the callers turn it into text / a status.
 */
export function agentUpdatePlaybook(workspaceId: string | null, args: AgentPlaybookUpdate): AgentPlaybookUpdateResult {
  const a = args ?? ({} as AgentPlaybookUpdate);
  if (a.op === 'replace' || a.op === 'reset')
    throw new PlaybookError(400, `"${a.op}" rewrites the whole playbook and is the user's to do (Shephrd app → Playbook). Use set-section, append-rule or remove-rule.`);
  if (!(AGENT_PLAYBOOK_OPS as readonly string[]).includes(a.op)) throw new PlaybookError(400, `op must be one of ${AGENT_PLAYBOOK_OPS.join(', ')}.`);
  const scope: PlaybookScope = a.scope ?? 'global';
  if (scope !== 'global' && scope !== 'workspace') throw new PlaybookError(400, 'scope must be "global" or "workspace".');
  if (scope === 'workspace' && !workspaceId) throw new PlaybookError(400, 'No Workspace to scope this to: use scope "global".');

  if (a.op === 'undo') {
    if (typeof a.changeId !== 'string' || !a.changeId) throw new PlaybookError(400, 'undo needs changeId (from read_playbook).');
    // Only a change this Workspace's agent can see: a global one, or one of this Workspace's override.
    const visible = readPlaybookView(workspaceId).history.find((c) => c.id === a.changeId);
    if (!visible) throw new PlaybookError(404, `No change ${a.changeId} in this Workspace's playbook history. Call read_playbook.`);
    const { change } = undoPlaybookChange(a.changeId, 'agent', workspaceId);
    const removed = change ? vanished(change.before, change.after) : [];
    return {
      changeId: change?.id ?? null,
      op: 'undo',
      scope: visible.scope,
      section: visible.section,
      rule: visible.rule,
      removed,
      note: `Undid ${visible.id} (${visible.op}).`,
    };
  }

  if (typeof a.reason !== 'string' || !a.reason.trim()) throw new PlaybookError(400, 'reason is required: quote or paraphrase what the user said.');
  const op = a.op as Exclude<AgentPlaybookOp, 'undo'>;
  const result = editPlaybook({
    scope,
    workspaceId: scope === 'workspace' ? workspaceId : null,
    op,
    section: a.section,
    body: a.body,
    rule: a.rule,
    reason: a.reason,
    by: 'agent',
  });
  const c = result.change;
  const removed = result.removed ?? (op === 'remove-rule' && c?.rule ? [c.rule] : []);
  return {
    changeId: c?.id ?? null,
    op,
    scope,
    section: c?.section ?? a.section ?? null,
    rule: c?.rule ?? a.rule ?? null,
    removed,
    note: c ? `Recorded as ${c.id}; the user can undo it.` : 'Nothing changed (it was already there); nothing recorded.',
  };
}
