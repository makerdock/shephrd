import express from 'express';
import { ARTIFACT_DECISION_LIMITS } from '@shephrd/shared';
import type { ArtifactDecisionAnswer, ArtifactDecisionChoice, ArtifactDecisionResult, ArtifactDecisionState, OutcomeDecisionKind } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { awaitingUser } from '../workspace-agent/outcomes.ts';
import { planForArtifact } from '../workspace-agent/plan-registry.ts';
import { ArtifactError, getArtifact } from './store.ts';

/**
 * A plan page decides itself, from inside the app (docs/API.md "Artifact decisions"). The page posts to the host
 * (`shephrd:decision`, mac/…/ArtifactBridge.swift); the host calls these routes with the artifact id it loaded. The plan
 * is looked up here from that id (`PlanRecord.artifactId`), never taken from the page, and the decision goes through
 * `Attention.decide`: the same ledger update and message to the Session as the chat card's buttons.
 *
 * - `GET /artifacts/:id/decision` → `ArtifactDecisionState` (404 when no plan is this artifact).
 * - `POST /artifacts/:id/decision` `{choice, version, planId, deliveredAt, note?, answers?}` → `ArtifactDecisionResult`; 400 for a bad body
 *   or a folded note over the stored limit, 409 for a `version` that isn't current (republished since the host opened it), for
 *   a `planId` / `deliveredAt` other than the current plan's (another delivery arrived while the confirmation was up) and
 *   once the plan isn't waiting for a decision (decided, dispatched, done, or changes requested and not delivered again).
 * Both are on the LAN (lan/app.ts) like `/attention/outcome`; the phone is the only other client.
 */

export interface DecisionDeps {
  hasWorkspace: (id: string) => boolean;
  decide: (id: string, kind: OutcomeDecisionKind, note: string | null) => Promise<unknown>;
}

const CHOICES: readonly ArtifactDecisionChoice[] = ['approve', 'request-changes'];
const L = ARTIFACT_DECISION_LIMITS;

const text = (v: unknown, max: number, what: string): string => {
  if (typeof v !== 'string') throw new ArtifactError(400, `${what} must be text`);
  if (v.length > max) throw new ArtifactError(400, `${what} is over ${max} characters`);
  return v.trim();
};

export interface ReadDecision {
  choice: ArtifactDecisionChoice;
  version: number;
  planId: string;
  deliveredAt: number;
  note: string | null;
  answers: ArtifactDecisionAnswer[];
}

/** The request body, checked: exact keys, the bridge's limits. Throws `ArtifactError(400)`. */
export function readDecision(body: unknown): ReadDecision {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ArtifactError(400, 'a JSON object is required');
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!['choice', 'version', 'planId', 'deliveredAt', 'note', 'answers'].includes(k)) throw new ArtifactError(400, `unknown field ${k}`);
  if (!CHOICES.includes(b.choice as ArtifactDecisionChoice)) throw new ArtifactError(400, `choice must be ${CHOICES.join(' or ')}`);
  if (!Number.isInteger(b.version)) throw new ArtifactError(400, 'version is required (the artifact version the decision is about)');
  if (typeof b.planId !== 'string' || !b.planId) throw new ArtifactError(400, 'planId is required (from GET /artifacts/:id/decision)');
  if (typeof b.deliveredAt !== 'number' || !Number.isFinite(b.deliveredAt)) throw new ArtifactError(400, 'deliveredAt is required (from GET /artifacts/:id/decision)');
  const note = b.note == null ? null : text(b.note, L.note, 'note') || null;
  const rawAnswers = b.answers ?? [];
  if (!Array.isArray(rawAnswers) || rawAnswers.length > L.answers) throw new ArtifactError(400, `answers is a list of at most ${L.answers}`);
  const answers = rawAnswers.map((a, i): ArtifactDecisionAnswer => {
    if (!a || typeof a !== 'object') throw new ArtifactError(400, `answers[${i}] must be an object`);
    for (const k of Object.keys(a)) if (!['id', 'question', 'answer'].includes(k)) throw new ArtifactError(400, `answers[${i}]: unknown field ${k}`);
    const r = a as Record<string, unknown>;
    return { id: text(r.id, 40, `answers[${i}].id`), question: text(r.question, L.text, `answers[${i}].question`), answer: text(r.answer, L.text, `answers[${i}].answer`) };
  });
  if (b.choice === 'request-changes' && !note && !answers.some((a) => a.answer)) throw new ArtifactError(400, 'say what to change (note) for request-changes');
  return { choice: b.choice as ArtifactDecisionChoice, version: b.version as number, planId: b.planId, deliveredAt: b.deliveredAt, note, answers };
}

/** What the Session reads: the note, then each answered question, secrets redacted. The viewer's confirmation shows the same text (`ArtifactBridge.fullNote`). */
export function decisionNote(d: ReadDecision): string | null {
  const lines = d.answers.map((a) => `${a.id}. ${a.question} → ${a.answer || 'open'}`);
  const out = [d.note, lines.length ? `Answers from the artifact:\n${lines.join('\n')}` : null].filter(Boolean).join('\n\n');
  return out ? redact(out) : null;
}

export function artifactDecisionRouter(deps: DecisionDeps) {
  const r = express.Router();
  const load = (id: string) => {
    const a = getArtifact(id);
    if (!a || !deps.hasWorkspace(a.workspaceId)) throw new ArtifactError(404, 'no such artifact');
    const plan = planForArtifact(a.id);
    const req = plan ? getRequest(plan.requestId) : null;
    if (!plan || !req) throw new ArtifactError(404, 'this artifact is not a plan');
    // Open = the card is up: a draft whose delivery has no decision yet. After "request changes" it waits for the next delivery.
    return { artifact: a, plan, req, open: plan.status === 'draft' && req.delivery?.outcome === 'plan' && awaitingUser(req) };
  };
  const fail = (res: express.Response, err: unknown) => {
    const status = (err as { status?: number }).status;
    res.status(err instanceof ArtifactError || typeof status === 'number' ? (status as number) : 500).json({ error: (err as Error).message });
  };

  r.get('/artifacts/:id/decision', (req, res) => {
    try {
      const { plan, req: request, open } = load(String(req.params.id));
      const out: ArtifactDecisionState = { planId: plan.id, requestId: plan.requestId, title: plan.title, status: plan.status, decidable: open, deliveredAt: request.delivery?.deliveredAt ?? null };
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/artifacts/:id/decision', async (req, res) => {
    try {
      const { artifact, plan, req: request, open } = load(String(req.params.id));
      const d = readDecision(req.body);
      if (d.version !== artifact.version) throw new ArtifactError(409, `This plan is at v${artifact.version} now. Close it and open it again to read that version before you decide.`);
      // The newest plan naming this artifact is looked up again here: it must still be the one whose title the user confirmed.
      if (d.planId !== plan.id || d.deliveredAt !== request.delivery?.deliveredAt) throw new ArtifactError(409, 'This plan was delivered again while you were deciding. Check it and decide again.');
      if (!open) throw new ArtifactError(409, plan.status === 'draft' ? 'this plan is not waiting for a decision' : `this plan is ${plan.status}; it can't be decided again`);
      const note = decisionNote(d);
      // `applyDecision` keeps this many characters: refuse rather than drop the last answers.
      if (note && note.length > L.note) throw new ArtifactError(400, `The note and answers are ${note.length} characters together; the limit is ${L.note}. Shorten the note.`);
      await deps.decide(`outcome:${plan.requestId}`, d.choice, note);
      const out: ArtifactDecisionResult = { ok: true, status: d.choice === 'approve' ? 'approved' : 'draft' };
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
