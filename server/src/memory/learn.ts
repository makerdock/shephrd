import type { PlaybookChange, RequestRecord } from '@shephrd/shared';
import { decisionMemory, type Distilled, distilMessage, outcomeMemory, playbookMemory } from './distil.ts';
import { forget, GLOBAL, remember } from './memory.ts';

/**
 * Automatic memory writes: the I/O half of distil.ts. Each function turns one thing that happened into durable memories
 * (deduped and superseded by `remember`, redacted by it and again by the database layer). Called from:
 * - agent.ts: every message the user types to the Workspace agent (`learnFromMessage`);
 * - chat-ask.ts / attention.ts: a decision card picked (`learnDecision`);
 * - playbook/store.ts change listener (routes.ts): a rule added or removed (`learnPlaybookChange`);
 * - routes.ts `/mcp/report` `delivered`, and attention.ts auto-close on merged PRs (`learnOutcome`).
 * Never throws: memory is best effort and must not break what it records.
 */

/** `said`: the user's own words just now, so a wording they deleted before may be learned again (memory.ts). */
function write(workspaceId: string, ref: string, d: Distilled | null, said = false): number | null {
  if (!d) return null;
  try {
    return remember({ kind: d.kind, ref, workspaceId, text: d.text, importance: d.importance, said });
  } catch {
    return null;
  }
}

/** The user's message to the Workspace agent: keep its preferences, decisions and project facts. */
export function learnFromMessage(workspaceId: string, text: string, ref = 'chat'): number {
  let n = 0;
  for (const d of distilMessage(text)) if (write(workspaceId, ref, d, true) !== null) n++;
  return n;
}

/** A decision card the user picked (a `chat.kind: 'decision'` request with `chosen`). */
export function learnDecision(r: RequestRecord): number | null {
  const chat = r.chat;
  if (chat?.kind !== 'decision' || !chat.chosen) return null;
  const label = chat.choices?.find((c) => c.key === chat.chosen)?.label ?? null;
  return write(r.workspaceId, r.id, decisionMemory(chat.question ?? r.text, chat.chosen, label), true);
}

/** A playbook change: an added rule is a standing preference; a removed one is forgotten (marked stale). */
export function learnPlaybookChange(change: Pick<PlaybookChange, 'id' | 'op' | 'workspaceId' | 'section' | 'rule' | 'undoneBy'>): number | null {
  const ws = change.workspaceId ?? GLOBAL;
  if (!change.rule) return null;
  const d = playbookMemory(change.rule, change.section);
  if (!d) return null;
  try {
    if (change.op === 'append-rule') return write(ws, `playbook:${change.id}`, d, true);
    if (change.op === 'remove-rule') return forget(ws, 'preference', d.text);
  } catch {
    // best effort
  }
  return null;
}

/** What came out of a request: a delivered plan/ops/answer, or merged PRs. */
export function learnOutcome(workspaceId: string, ref: string, what: string, request: string | null, detail: string | null = null): number | null {
  return write(workspaceId, ref, outcomeMemory(what, request, detail));
}
