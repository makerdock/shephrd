/**
 * The full text of a delivered report (`report_to_workspace` status `delivered`), for the Workspace agent.
 *
 * - `agentDeliveredText`: the `[report]` tail the agent is sent. Details are never cut mid-sentence: over
 *   `REPORT_DETAILS_CAP` they are cut at a line boundary and end with a pointer to `read_report`.
 * - `findReport`: resolves a request id, a Session id (tab or pane) or an artifact id to the stored delivery, so the
 *   text is readable after an ops/answer Session auto-closed and its box was deleted (the ledger keeps it).
 */
import type { OutcomeDelivery, RequestRecord } from '@shephrd/shared';
import { getRequest, listRequests } from './ledger.ts';

export const REPORT_DETAILS_CAP = 8000;
export const REPORT_COMMAND_CAP = 2000;

/** `text` cut to at most `max` characters at a line boundary (a hard cut only when one line is longer), or whole. */
export function capAtLine(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const head = text.slice(0, max);
  const nl = head.lastIndexOf('\n');
  return { text: (nl > max / 2 ? head.slice(0, nl) : head).trimEnd(), cut: true };
}

export function agentDeliveredText(d: OutcomeDelivery, requestId: string | null): string {
  const ref = requestId ?? d.orchestratorId ?? '';
  // The pointer comes first: the remembered copy of this text must keep it however long the details are.
  const pointer = ` (full text any time: read_report ${ref})`;
  let details = '';
  if (d.details) {
    const c = capAtLine(d.details, REPORT_DETAILS_CAP);
    details = ` (${c.text}${c.cut ? `\n… [cut at ${REPORT_DETAILS_CAP} chars: full report: read_report ${ref}]` : ''})`;
  }
  const command = d.command ? `; the user must run: ${capAtLine(d.command, REPORT_COMMAND_CAP).text}` : '';
  return ` Delivered ${d.outcome}${d.artifactId ? ` ${d.artifactId}` : ''}${d.link ? ` ${d.link}` : ''}${pointer}${details}${command}. It is on the user's "Needs you" card.`;
}

export interface FoundReport {
  requestId: string;
  request: string;
  status: RequestRecord['status'];
  delivery: OutcomeDelivery;
  /** The user's call on the request's latest delivery; null for another Session's earlier one. */
  decision: RequestRecord['decision'];
  /** The delivery's text was cut at the 20,000-character caps (`[truncated N chars]` marks where). */
  truncated: boolean;
  /** Other Sessions' deliveries on the same request (ask for one by its Session id). */
  others: { orchestratorId: string | null; outcome: string; deliveredAt: number }[];
}

const same = (a: OutcomeDelivery, b: OutcomeDelivery) => a.orchestratorId === b.orchestratorId && a.deliveredAt === b.deliveredAt;

const deliveriesOf = (r: RequestRecord): OutcomeDelivery[] => {
  const all = [...(r.deliveries ?? [])];
  if (r.delivery && !all.some((d) => same(d, r.delivery!))) all.push(r.delivery);
  return all;
};

const found = (r: RequestRecord, d: OutcomeDelivery): FoundReport => ({
  requestId: r.id,
  request: r.text,
  status: r.status,
  delivery: d,
  decision: r.delivery && same(d, r.delivery) ? (r.decision ?? null) : null,
  truncated: (d.truncatedChars ?? 0) > 0,
  others: deliveriesOf(r)
    .filter((x) => !same(x, d))
    .map((x) => ({ orchestratorId: x.orchestratorId, outcome: x.outcome, deliveredAt: x.deliveredAt })),
});

/**
 * Request id (`req_…`: its latest delivery), Session id / pane id / label (only that Session's own delivery), or artifact
 * id, within one Workspace. A Session that never delivered is null: it never gets another Session's report.
 */
export function findReport(workspaceId: string, key: string): FoundReport | null {
  const k = key.trim();
  if (!k) return null;
  const own = (r: RequestRecord | null) => (r && r.workspaceId === workspaceId ? r : null);
  const direct = own(getRequest(k));
  if (direct?.delivery) return found(direct, direct.delivery);
  const all = listRequests(workspaceId, 500);
  for (const r of all) {
    const hit = deliveriesOf(r).find((d) => d.artifactId === k);
    if (hit) return found(r, hit);
  }
  for (const r of all) {
    const ids = new Set([k]);
    for (const s of r.sessions) if (s.orchestratorId === k || s.paneId === k || s.label === k) ids.add(s.orchestratorId);
    const hit = deliveriesOf(r)
      .filter((d) => d.orchestratorId && ids.has(d.orchestratorId))
      .at(-1);
    if (hit) return found(r, hit);
  }
  return null;
}
