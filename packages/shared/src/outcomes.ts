import type { OutcomeDecisionKind, SessionOutcome } from './shephrd.ts';

/** Every `SessionOutcome`, in the order the Workspace agent's tool lists them. `pr` is the default. */
export const SESSION_OUTCOMES: readonly SessionOutcome[] = ['pr', 'plan', 'ops', 'answer'];

/** The decisions a delivered plan/ops/answer card offers, in button order (primary first). */
export const OUTCOME_DECISIONS: Record<Exclude<SessionOutcome, 'pr'>, readonly OutcomeDecisionKind[]> = {
  plan: ['approve', 'request-changes'],
  ops: ['done', 'retry'],
  answer: ['acknowledge'],
};

/** A stamp or a stored value as an outcome; anything else (absent, an old Session) is `pr`. */
export function sessionOutcome(v: unknown): SessionOutcome {
  return v === 'plan' || v === 'ops' || v === 'answer' ? v : 'pr';
}
