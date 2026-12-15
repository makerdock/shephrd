import { randomUUID } from 'node:crypto';
import type { PlanRecord, PlanStatus, RequestRecord } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';
import { getRequest, remember, saveRequest } from './ledger.ts';

/**
 * The plan registry: every plan fleet-planner (or a `plan` Session) produces for a request, durable and discoverable, so
 * a plan is never lost in a chat. One plan per request (a redelivery updates it). It hangs off the request ledger: the
 * request carries `planId`, the plan carries `requestId`, and the plan's life is `draft` (delivered) → `approved` (the
 * user approved the plan card) → `dispatched` (an execution Session started) → `done` (the request is done).
 * Planner-first enforcement reads `planReady` (sessions.ts `intakeGate`).
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS plan_registry (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plan_registry_ws ON plan_registry (workspace_id, updated_at);
  CREATE INDEX IF NOT EXISTS plan_registry_req ON plan_registry (request_id);
`);

const put = db.prepare(`INSERT OR REPLACE INTO plan_registry (id, workspace_id, request_id, updated_at, json) VALUES (?, ?, ?, ?, ?)`);

function save(p: PlanRecord): PlanRecord {
  p.updatedAt = Date.now();
  put.run(p.id, p.workspaceId, p.requestId, p.updatedAt, JSON.stringify(p));
  return p;
}

export function getPlan(id: string): PlanRecord | null {
  const row = db.prepare(`SELECT json FROM plan_registry WHERE id = ?`).get(id) as { json: string } | undefined;
  return row ? parseJson<PlanRecord>(row.json) : null;
}

export function planForRequest(requestId: string): PlanRecord | null {
  const row = db.prepare(`SELECT json FROM plan_registry WHERE request_id = ? ORDER BY updated_at DESC LIMIT 1`).get(requestId) as { json: string } | undefined;
  return row ? parseJson<PlanRecord>(row.json) : null;
}

export function listPlans(workspaceId: string, status?: PlanStatus, limit = 50): PlanRecord[] {
  const rows = db.prepare(`SELECT json FROM plan_registry WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?`).all(workspaceId, limit) as { json: string }[];
  const plans = rows.map((r) => parseJson<PlanRecord>(r.json));
  return status ? plans.filter((p) => p.status === status) : plans;
}

export interface PlanInput {
  title: string;
  artifactId?: string | null;
  path?: string | null;
  tickets?: string[];
}

/** Register (or update, on a redelivery) the plan for a request as a draft, and link it from the request. */
export function registerPlan(req: RequestRecord, input: PlanInput): PlanRecord {
  const now = Date.now();
  const prev = planForRequest(req.id);
  const plan: PlanRecord = {
    id: prev?.id ?? `plan_${randomUUID().slice(0, 8)}`,
    workspaceId: req.workspaceId,
    requestId: req.id,
    title: input.title.slice(0, 200),
    // A revised plan needs approving again; one already running keeps going.
    status: prev && (prev.status === 'dispatched' || prev.status === 'done') ? prev.status : 'draft',
    artifactId: input.artifactId ?? prev?.artifactId ?? null,
    path: input.path ?? prev?.path ?? null,
    tickets: input.tickets ?? prev?.tickets ?? [],
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  save(plan);
  if (req.planId !== plan.id) {
    req.planId = plan.id;
    saveRequest(req);
  }
  if (!prev) remember({ kind: 'plan', ref: plan.id, workspaceId: req.workspaceId, text: `Plan ${plan.id} "${plan.title}" for request ${req.id}: ${req.text}` });
  return plan;
}

const ORDER: PlanStatus[] = ['draft', 'approved', 'dispatched', 'done'];

/** Move a plan to `status` (never backwards, except `draft` when revised). Null when the request has no plan. */
export function setPlanStatus(requestId: string, status: PlanStatus): PlanRecord | null {
  const plan = planForRequest(requestId);
  if (!plan) return null;
  if (status !== 'draft' && ORDER.indexOf(status) <= ORDER.indexOf(plan.status)) return plan;
  plan.status = status;
  return save(plan);
}

/** The request is finished: a plan that was being executed is `done` (a plan whose execution never started is left as it is). */
export function finishPlan(requestId: string): PlanRecord | null {
  const plan = planForRequest(requestId);
  return plan?.status === 'dispatched' ? setPlanStatus(requestId, 'done') : plan;
}

/** Whether a request may start executing: its plan is approved (or already dispatched/done). */
export function planReady(requestId: string): boolean {
  const p = planForRequest(requestId);
  return !!p && p.status !== 'draft';
}

export const requestOfPlan = (p: PlanRecord): RequestRecord | null => getRequest(p.requestId);

/** The plan a published artifact is (its `artifactId`), newest first; null for an artifact that no plan points at. */
export function planForArtifact(artifactId: string): PlanRecord | null {
  const row = db.prepare(`SELECT json FROM plan_registry WHERE json_extract(json, '$.artifactId') = ? ORDER BY updated_at DESC LIMIT 1`).get(artifactId) as { json: string } | undefined;
  return row ? parseJson<PlanRecord>(row.json) : null;
}
