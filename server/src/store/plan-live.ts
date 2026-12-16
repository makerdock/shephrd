import type { ProjectPlan, SpawnedAgent, Todo, TodoStatus, Wave } from '@shephrd/shared';

/**
 * The live plan overlay: a Project's reported plan (`report_plan`, `store/plans.ts`) with each todo's live Worker filled
 * in. `report_plan` is the only writer of a todo's status, so a plan the agent didn't re-report after dispatching shows
 * every todo queued and unassigned while its Workers run. This joins the plan with the tab's live Workers
 * (`Orchestrator.spawned`) on every fleet poll. It is never stored: once the Worker is gone the todo reads as reported.
 *
 * A todo is bound to at most one live Worker, tried in this order:
 * 1. the todo's own `paneId` (the agent reported it);
 * 2. a Worker spawned for it (`spawn_worker {todoId}`, the `shephrd_todo` stamp);
 * 3. fallback: a Worker with no `todoId` whose title starts with the todo id as a whole word ("T2 …", "t2: …").
 *    A Worker with an explicit `todoId` is never bound by title, so a fallback can't take an explicit binding.
 *
 * For a bound todo: an empty `paneId` and `assignee` are filled in, and `queued` lifts to `running` (`blocked` when the
 * Worker is blocked). Anything the agent reported past queued (running, review, merged, blocked, failed) is kept. A
 * queued wave with a todo that is now running or blocked lifts to `running`.
 */
export function livePlan(plan: ProjectPlan, spawned: SpawnedAgent[]): ProjectPlan {
  const workers = spawned.filter((w) => w.role === 'task' || w.todoId);
  if (!workers.length) return plan;
  const byPane = new Map(workers.map((w) => [w.paneId, w]));
  const taken = new Set<string>();
  // Explicit bindings first, over the whole plan, so a title match on an earlier todo can't take a later todo's Worker.
  const all = plan.waves.flatMap((w) => w.todos);
  const bound = new Map<Todo, SpawnedAgent>();
  for (const t of all) {
    const w = (t.paneId ? byPane.get(t.paneId) : undefined) ?? workers.find((x) => x.todoId === t.id);
    if (w && !taken.has(w.paneId)) {
      taken.add(w.paneId);
      bound.set(t, w);
    }
  }
  // Then the title fallback, only among Workers spawned with no todoId.
  for (const t of all) {
    if (bound.has(t)) continue;
    const w = workers.find((x) => !x.todoId && !taken.has(x.paneId) && titleNames(x.title ?? '', t.id));
    if (w) {
      taken.add(w.paneId);
      bound.set(t, w);
    }
  }
  if (!bound.size) return plan;

  const waves = plan.waves.map((wave): Wave => {
    let changed = false;
    const todos = wave.todos.map((t) => {
      const w = bound.get(t);
      if (!w) return t;
      const next = overlay(t, w);
      if (next !== t) changed = true;
      return next;
    });
    if (!changed) return wave;
    const live = todos.some((t) => t.status === 'running' || t.status === 'blocked' || t.status === 'review');
    return { ...wave, todos, status: wave.status === 'queued' && live ? 'running' : wave.status };
  });
  return { ...plan, waves };
}

function overlay(t: Todo, w: SpawnedAgent): Todo {
  const status: TodoStatus = t.status === 'queued' ? (w.status === 'blocked' ? 'blocked' : 'running') : t.status;
  // The live Worker's pane: a reported paneId that is not a live Worker (it exited) loses to the one doing it now.
  const paneId = w.paneId;
  const assignee = t.assignee ?? assigneeOf(w);
  if (status === t.status && paneId === t.paneId && assignee === t.assignee) return t;
  return { ...t, status, paneId, assignee };
}

const HARNESS_LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', devin: 'Devin', droid: 'Droid', cursor: 'Cursor', copilot: 'Copilot' };

/** "Claude Code", or "Claude Code · Instabox" for a box. */
function assigneeOf(w: SpawnedAgent): string {
  const name = HARNESS_LABEL[w.harness] ?? HARNESS_LABEL[w.kind] ?? (w.kind && w.kind !== 'unknown' ? w.kind : 'Worker');
  return w.runner === 'cloud' ? `${name} · Instabox` : name;
}

/** Whether a Worker title leads with this todo id as a whole word: "T2 Mac rows" and "t2: rows" name T2; "T20 …" doesn't. */
export function titleNames(title: string, id: string): boolean {
  const t = title.trim().toLowerCase();
  const i = id.trim().toLowerCase();
  if (!i || !t.startsWith(i)) return false;
  const next = t.charAt(i.length);
  return next === '' || !/[a-z0-9_]/.test(next);
}
