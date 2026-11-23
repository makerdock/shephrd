import type { ProjectPlan, PullRequest, Todo, TodoStatus, Wave } from '@shephrd/shared';
import { db, parseJson } from './db.ts';

/**
 * The latest `ProjectPlan` each Project agent reported through the MCP tool `report_plan`, one row per Orchestrator
 * (herdr tab id). A plan outlives its tab, so a closed Project's last state can still be read.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS plans (
    orchestrator_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plans_ws ON plans (workspace_id);
`);

const upsert = db.prepare(
  `INSERT INTO plans (orchestrator_id, workspace_id, json, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT (orchestrator_id) DO UPDATE SET workspace_id = excluded.workspace_id, json = excluded.json, updated_at = excluded.updated_at`,
);
const byId = db.prepare(`SELECT json FROM plans WHERE orchestrator_id = ?`);
const all = db.prepare(`SELECT json FROM plans`);

export function savePlan(plan: ProjectPlan): ProjectPlan {
  upsert.run(plan.orchestratorId, plan.workspaceId, JSON.stringify(plan), plan.updatedAt);
  return plan;
}

export function getPlan(orchestratorId: string): ProjectPlan | null {
  const row = byId.get(orchestratorId) as { json: string } | undefined;
  return row ? parseJson<ProjectPlan>(row.json) : null;
}

export function allPlans(): Map<string, ProjectPlan> {
  const rows = all.all() as unknown as { json: string }[];
  return new Map(rows.map((r) => parseJson<ProjectPlan>(r.json)).map((p) => [p.orchestratorId, p]));
}

// ---- Validation of what an agent reports ------------------------------------------

const PLAN_STATUSES = new Set<ProjectPlan['status']>(['draft', 'planning', 'running', 'review', 'done', 'failed']);
const WAVE_STATUSES = new Set<Wave['status']>(['queued', 'running', 'merged', 'failed']);
const TODO_STATUSES = new Set<TodoStatus>(['queued', 'running', 'review', 'merged', 'blocked', 'failed']);
const PR_STATES = new Set<PullRequest['state']>(['draft', 'review', 'approved', 'merged', 'closed']);

export class PlanError extends Error {}

const str = (v: unknown, max = 400): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function pick<T extends string>(v: unknown, set: Set<T>, fallback: T): T {
  return typeof v === 'string' && set.has(v as T) ? (v as T) : fallback;
}

function readPr(v: unknown): PullRequest | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const number = num(o.number);
  const title = str(o.title);
  if (number === null || !title) return null;
  return {
    number,
    title,
    url: str(o.url, 500),
    detail: str(o.detail),
    state: pick(o.state, PR_STATES, 'review'),
    additions: num(o.additions),
    deletions: num(o.deletions),
  };
}

function readTodo(v: unknown, i: number): Todo | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const title = str(o.title);
  if (!title) return null;
  return {
    id: str(o.id, 64) ?? `t${i + 1}`,
    title,
    detail: str(o.detail),
    status: pick(o.status, TODO_STATUSES, 'queued'),
    tag: str(o.tag, 40),
    assignee: str(o.assignee, 40),
    paneId: str(o.paneId, 64),
    pr: num(o.pr),
    meta: str(o.meta, 40),
  };
}

/**
 * Turns an agent's `report_plan` body into a `ProjectPlan`, filling ids and timestamps the server owns. Unknown
 * statuses fall back to the quiet default rather than failing the report: agents phrase things loosely.
 */
export function readPlan(body: unknown, ids: { orchestratorId: string; workspaceId: string }, prev: ProjectPlan | null): ProjectPlan {
  if (!body || typeof body !== 'object') throw new PlanError('plan must be an object');
  const o = body as Record<string, unknown>;
  const title = str(o.title, 120) ?? prev?.title;
  if (!title) throw new PlanError('plan needs a title');
  const wavesIn = Array.isArray(o.waves) ? o.waves : [];
  const waves: Wave[] = wavesIn.slice(0, 20).map((w, wi): Wave => {
    const wo = (w ?? {}) as Record<string, unknown>;
    const todos = (Array.isArray(wo.todos) ? wo.todos : []).slice(0, 50).map(readTodo).filter((t): t is Todo => !!t);
    return {
      n: num(wo.n) ?? wi + 1,
      summary: str(wo.summary) ?? '',
      status: pick(wo.status, WAVE_STATUSES, 'queued'),
      note: str(wo.note),
      todos,
    };
  });
  const status = pick(o.status, PLAN_STATUSES, prev?.status ?? 'running');
  const plan: ProjectPlan = {
    orchestratorId: ids.orchestratorId,
    workspaceId: ids.workspaceId,
    title,
    status,
    branch: str(o.branch, 120) ?? prev?.branch ?? null,
    prd: str(o.prd, 40) ?? prev?.prd ?? null,
    prdUrl: str(o.prdUrl, 500) ?? prev?.prdUrl ?? null,
    waves: wavesIn.length ? waves : (prev?.waves ?? []),
    pullRequests: Array.isArray(o.pullRequests)
      ? o.pullRequests.slice(0, 50).map(readPr).filter((p): p is PullRequest => !!p)
      : (prev?.pullRequests ?? []),
    finalPr: o.finalPr === undefined ? (prev?.finalPr ?? null) : readPr(o.finalPr),
    startedAt: prev?.startedAt ?? (status === 'draft' ? null : Date.now()),
    updatedAt: Date.now(),
  };
  return stampCompletion(plan, prev);
}

/**
 * Completion times the server owns: a todo, wave or the plan gets `completedAt` the first report that marks it done
 * (`merged`, or `done` for the plan) and keeps that time on every repeat report; it is cleared if a later report
 * takes it out of done. Todos are matched to the previous report by id, waves by `n`.
 */
export function stampCompletion(plan: ProjectPlan, prev: ProjectPlan | null, now = Date.now()): ProjectPlan {
  const keep = (done: boolean, before: number | null | undefined) => (done ? (before ?? now) : null);
  const prevWaves = new Map((prev?.waves ?? []).map((w) => [w.n, w]));
  const prevTodos = new Map((prev?.waves ?? []).flatMap((w) => w.todos).map((t) => [t.id, t]));
  const waves = plan.waves.map((w) => ({
    ...w,
    todos: w.todos.map((t) => ({ ...t, completedAt: keep(t.status === 'merged', prevTodos.get(t.id)?.completedAt) })),
    completedAt: keep(w.status === 'merged', prevWaves.get(w.n)?.completedAt),
  }));
  return { ...plan, waves, completedAt: keep(plan.status === 'done', prev?.completedAt) };
}

/** Todos done / total, as the tab strip shows it (`6/11`). Merged counts as done. */
export function planProgress(plan: ProjectPlan): { done: number; total: number } {
  const todos = plan.waves.flatMap((w) => w.todos);
  return { done: todos.filter((t) => t.status === 'merged').length, total: todos.length };
}
