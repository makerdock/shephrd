import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TriageDecision } from '@shephrd/shared';
import { getRequest } from './ledger.ts';
import { intakeGate, markDispatched } from './intake.ts';
import { finishPlan, listPlans, planForRequest, planReady, registerPlan, setPlanStatus } from './plan-registry.ts';

const decide = (cls: 'direct' | 'planned') => async (i: { requestId: string }): Promise<TriageDecision> => ({ class: cls, reason: 'test', source: 'heuristic', requestId: i.requestId, at: 1 });
const ws = () => `ws_${Math.random().toString(36).slice(2, 8)}`;

test('direct: one executing Session, decision recorded on the request', async () => {
  const w = ws();
  const g = await intakeGate(w, { request: 'fix typo', prompt: 'p', kind: 'bug' }, decide('direct'));
  assert.equal(g.outcome, 'pr');
  assert.equal(g.planFirst, false);
  assert.equal(getRequest(g.req.id)?.triage?.class, 'direct');
  assert.equal(getRequest(g.req.id)?.triage?.requestId, g.req.id);
});

test('planned: planner first, then execution only after the plan is approved; registry tracks the plan', async () => {
  const w = ws();
  const g1 = await intakeGate(w, { request: 'big feature', prompt: 'p', kind: 'feature' }, decide('planned'));
  // the declared outcome is kept; plan-first is a flag stored on the request
  assert.equal(g1.outcome, 'pr');
  assert.equal(g1.planFirst, true);
  assert.equal(getRequest(g1.req.id)?.planFirst, true);
  markDispatched(g1);
  assert.equal(planForRequest(g1.req.id), null);
  // the plan session delivers: registered as a draft, linked from the request
  const plan = registerPlan(g1.req, { title: 'Big feature plan', artifactId: 'art-abcdef', tickets: ['t1', 't2'] });
  assert.equal(plan.status, 'draft');
  assert.equal(getRequest(g1.req.id)?.planId, plan.id);
  assert.equal(listPlans(w).length, 1);
  // not approved: a second spawn for the same request is still planner-first, and is not re-triaged
  const again = await intakeGate(w, { request: 'big feature', prompt: 'p', kind: 'feature', requestId: g1.req.id }, decide('direct'));
  assert.equal(again.outcome, 'pr');
  assert.equal(again.planFirst, true);
  assert.equal(again.triage?.class, 'planned');
  assert.equal(planReady(g1.req.id), false);
  // approved: execution passes the gate, then dispatches, then finishes
  setPlanStatus(g1.req.id, 'approved');
  const g2 = await intakeGate(w, { request: 'big feature', prompt: 'p', kind: 'feature', requestId: g1.req.id }, decide('direct'));
  assert.equal(g2.outcome, 'pr');
  assert.equal(g2.planFirst, false);
  markDispatched(g2);
  assert.equal(planForRequest(g1.req.id)?.status, 'dispatched');
  finishPlan(g1.req.id);
  assert.equal(planForRequest(g1.req.id)?.status, 'done');
  assert.equal(listPlans(w, 'done').length, 1);
});

test('an explicit plan/answer outcome is not gated or triaged', async () => {
  const g = await intakeGate(ws(), { request: 'research', prompt: 'p', kind: 'feature', outcome: 'answer' }, decide('planned'));
  assert.equal(g.outcome, 'answer');
  assert.equal(g.triage, null);
  assert.equal(g.planFirst, false);
  const p = await intakeGate(ws(), { request: 'design', prompt: 'p', kind: 'feature', outcome: 'plan' }, decide('planned'));
  assert.equal(p.outcome, 'plan');
  assert.equal(p.planFirst, false);
});

test('finishPlan leaves a plan that never started executing alone; a revised plan stays running', async () => {
  const g = await intakeGate(ws(), { request: 'x', prompt: 'p', kind: 'feature' }, decide('planned'));
  registerPlan(g.req, { title: 'p' });
  finishPlan(g.req.id);
  assert.equal(planForRequest(g.req.id)?.status, 'draft');
  setPlanStatus(g.req.id, 'dispatched');
  assert.equal(registerPlan(g.req, { title: 'p v2' }).status, 'dispatched');
});
