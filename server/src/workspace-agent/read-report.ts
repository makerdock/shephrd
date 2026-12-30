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
  let details = '';
  if (d.details) {
    const c = capAtLine(d.details, REPORT_DETAILS_CAP);
    details = ` (${c.text}${c.cut ? `\n… [cut: full report: read_report ${ref}]` : ''})`;
  }
  const command = d.command ? `; the user must run: ${capAtLine(d.command, REPORT_COMMAND_CAP).text}` : '';
  return ` Delivered ${d.outcome}${d.artifactId ? ` ${d.artifactId}` : ''}${d.link ? ` ${d.link}` : ''}${details}${command}. It is on the user's "Needs you" card (full text any time: read_report ${ref}).`;
}

export interface FoundReport {
  requestId: string;
  request: string;
  status: RequestRecord['status'];
  delivery: OutcomeDelivery;
  decision: RequestRecord['decision'];
}

/** Request id (`req_…`), Session id (tab id, pane id or its label), or artifact id (`art-…`), within one Workspace. */
export function findReport(workspaceId: string, key: string): FoundReport | null {
  const k = key.trim();
  if (!k) return null;
  const pick = (r: RequestRecord | null): FoundReport | null =>
    r && r.workspaceId === workspaceId && r.delivery ? { requestId: r.id, request: r.text, status: r.status, delivery: r.delivery, decision: r.decision ?? null } : null;
  const direct = pick(getRequest(k));
  if (direct) return direct;
  const all = listRequests(workspaceId, 500);
  const hit =
    all.find((r) => r.delivery?.artifactId === k) ??
    all.find((r) => r.delivery?.orchestratorId === k) ??
    all.find((r) => r.sessions.some((s) => s.orchestratorId === k || s.paneId === k || s.label === k));
  return pick(hit ?? null);
}
