import type { AttentionItem, Orchestrator, SessionPr, SessionTodo, TodoPr, WorkspaceTodoGroup, WorkspaceTodoItem, WorkspaceTodoNeeds, WorkspaceTodos } from '@shephrd/shared';

/**
 * The Workspace's combined todo list (`GET /api/workspaces/:id/todos`): every live Session's open todos grouped by
 * Session, plus the open Needs-you cards as rows. Pure: the route hands it the fleet's Sessions (their lists ride on
 * `Orchestrator.todos`), the PR list the PRs sidebar already reads (`Attention.workspacePrs`, cached: no poll of its
 * own) and the live cards (`Attention.list`), so it never reads GitHub itself.
 */

const PR_REF = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)|(?<![\w&/])#(\d+)\b/;

const chip = (p: { url: string; number: number | null; state: TodoPr['state']; checks: TodoPr['checks'] }): TodoPr | null =>
  p.number === null ? null : { number: p.number, url: p.url, state: p.state, checks: p.checks };

/** The PR a title names (`#123` or a PR link), looked up in the Session's own PRs first, then the Workspace's. */
export function prInTitle(title: string, own: TodoPr[], all: TodoPr[]): TodoPr | null {
  const m = PR_REF.exec(title);
  // A link names its repo too: another repo's #12 is not this one's.
  if (m?.[1]) return all.find((p) => p.url.toLowerCase() === m[0].toLowerCase()) ?? null;
  const n = m ? Number(m[2]) : NaN;
  if (!Number.isFinite(n)) return null;
  return own.find((p) => p.number === n) ?? all.find((p) => p.number === n) ?? null;
}

/**
 * Each item with its subtasks right after it, the top-level ones in the given order. The stored list appends a subtask at
 * the end, so drawn as it is, it would sit under whatever item came last. A subtask whose parent is not in `list` (a done
 * one under an open parent) stands alone, with no `parentId`.
 */
function nested(list: SessionTodo[]): SessionTodo[] {
  const ids = new Set(list.map((t) => t.id));
  return list
    .filter((t) => !t.parentId || !ids.has(t.parentId))
    .flatMap((top) => [{ ...top, parentId: null }, ...list.filter((t) => t.parentId === top.id)]);
}

export function buildWorkspaceTodos(workspaceId: string, orchestrators: Orchestrator[], prs: SessionPr[], cards: AttentionItem[]): WorkspaceTodos {
  const all = prs.flatMap((p) => chip(p) ?? []);
  const byUrl = new Map(all.map((p) => [p.url, p]));

  const groups: { g: WorkspaceTodoGroup; since: number }[] = [];
  for (const o of orchestrators) {
    if (o.level !== 'project' || o.archivedAt || !o.todos?.length) continue;
    const mine = prs.filter((p) => p.session.orchestratorId === o.id).flatMap((p) => chip(p) ?? []);
    const item = (t: SessionTodo): WorkspaceTodoItem => ({
      id: t.id,
      title: t.title,
      status: t.status as WorkspaceTodoItem['status'],
      parentId: t.parentId,
      pr: prInTitle(t.title, mine, all),
    });
    const open = o.todos.filter((t) => t.status === 'pending' || t.status === 'in_progress');
    const done = o.todos.filter((t) => t.status === 'done');
    if (!open.length && !done.length) continue;
    // In progress first, then pending; the list is oldest first and the sort is stable.
    const rank = (t: { status: string }) => (t.status === 'in_progress' ? 0 : 1);
    groups.push({
      since: Math.min(...o.todos.map((t) => t.createdAt)),
      g: {
        orchestratorId: o.id,
        name: o.name,
        items: nested([...open].sort((a, b) => rank(a) - rank(b))).map(item),
        done: nested([...done].sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))).map(item),
        prs: mine,
      },
    });
  }
  // The Orchestrator carries no start time: its first todo is the nearest thing, and a newer Session's list starts later.
  groups.sort((a, b) => b.since - a.since);

  const needsYou: WorkspaceTodoNeeds[] = cards
    .map((c) => ({
      id: c.id,
      kind: c.kind,
      title: c.title,
      at: c.at,
      orchestratorId: c.orchestratorId,
      pr: c.pr ? (byUrl.get(c.pr.url) ?? chip(c.pr)) : null,
    }))
    .sort((a, b) => b.at - a.at);

  return { workspaceId, needsYou, sessions: groups.map((x) => x.g) };
}
