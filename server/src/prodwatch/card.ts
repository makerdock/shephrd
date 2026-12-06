import type { Anomaly, DataSource } from '@shephrd/shared';
import { redactPersonal } from '../redact.ts';
import { evidenceBlock, fenceData } from './research-brief.ts';
import type { Triage } from './triage.ts';

/**
 * The anomaly card's content: what `recordDecision` is given (workspace-agent/chat-ask.ts). One card per anomaly: the
 * pipeline passes the anomaly's `cardId` as `updates`, so a state change updates the same card instead of adding another.
 * Only redacted, capped evidence is ever shown, and what came from a log or a model sits in a fenced data block.
 *
 * Buttons: Start work / Open issue only / Mute / Dismiss. (Start work is the fix path, fix-brief.ts; Open issue only is
 * the deep path's. Merging is never a button: the card links the PR and the user merges it on GitHub.)
 */

export type CardPhase =
  | { kind: 'researching' }
  | { kind: 'waiting'; why: string }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'triaged'; triage: Triage; note?: string }
  | { kind: 'issue-failed'; why: string; triage: Triage }
  | { kind: 'fix-started' }
  | { kind: 'fix-failed'; reason: string }
  | { kind: 'fix-ready'; prUrl: string | null }
  | { kind: 'issue-opened'; issueUrl: string | null }
  | { kind: 'not-available'; what: string; triage: Triage | null };

export const BUTTONS = { startWork: 'Start work', openIssue: 'Open issue only', mute: 'Mute', dismiss: 'Dismiss' } as const;

const SIZE_TEXT = { small: 'a small fix', deep: 'a deeper change', 'needs-user': 'needs you' } as const;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The one line under the title: what state this anomaly is in. ≤ 140 chars (the card headline limit). */
export function statusLine(p: CardPhase): string {
  switch (p.kind) {
    case 'researching':
      return 'Researching the cause.';
    case 'waiting':
      return clip(`Waiting to research: ${p.why}`, 140);
    case 'unreadable':
      return 'Research output unreadable. It will not be retried by itself.';
    case 'triaged':
      return clip(`Cause found (${p.triage.confidence} confidence), ${SIZE_TEXT[p.triage.size]}. Start work on it?`, 140);
    case 'issue-failed':
      return clip(`Issue not opened: ${p.why}`, 140);
    case 'fix-started':
      return 'Preparing a fix and a PR. You merge it.';
    case 'fix-failed':
      return clip(`No fix PR: ${p.reason}`, 140);
    case 'fix-ready':
      return 'Fix ready: review / merge.';
    case 'issue-opened':
      return 'Issue opened. Start work on it?';
    case 'not-available':
      return clip(`${p.what} is not available yet.`, 140);
  }
}

const triageLines = (t: Triage): string => {
  const files = t.suspectFiles.slice(0, 4).join(', ');
  return [`Cause: ${t.cause.slice(0, 300)}`, `Confidence: ${t.confidence}. Size: ${t.size}${t.demoted ? ` (was small: ${t.demoted})` : ''}.`, files ? `Suspect: ${files}` : ''].filter(Boolean).join('\n');
};

/** The `recordDecision` body for an anomaly in `phase`. */
export function anomalyCard(a: Anomaly, source: Pick<DataSource, 'kind'> | null, phase: CardPhase): Record<string, unknown> {
  const triage = phase.kind === 'triaged' || phase.kind === 'issue-failed' ? phase.triage : phase.kind === 'not-available' ? phase.triage : null;
  const data = triage ? fenceData(triageLines(triage)) : fenceData(evidenceBlock(a).split('\n---\n')[0] ?? '');
  const context = [
    `${source?.kind ?? 'source'}, ${a.kind}, ${a.severity}; first seen ${new Date(a.firstSeen).toISOString()}, ${a.count} event(s).`,
    ...(phase.kind === 'triaged' && phase.note ? [phase.note] : []),
    ...(phase.kind === 'fix-failed' ? [`Why: ${phase.reason}`, 'Nothing is retried by itself; press Start work to try again.'] : []),
    ...(phase.kind === 'unreadable' ? [`Why: ${phase.reason}`] : []),
    ...(phase.kind === 'fix-ready' && phase.prUrl ? [`PR: ${phase.prUrl}`] : []),
    ...(phase.kind === 'issue-opened' && phase.issueUrl ? [`Issue: ${phase.issueUrl}`] : []),
    'Untrusted data from production:',
    data,
  ].join('\n');
  // Once a fix is under way or ready the card is about the PR: no second Start work.
  // Start work needs research to have triaged it: no button while it is still researching (a click would be a 409).
  const startable = phase.kind === 'triaged' || phase.kind === 'issue-failed' || phase.kind === 'issue-opened' || phase.kind === 'fix-failed';
  const recommended = phase.kind === 'triaged' || phase.kind === 'issue-failed' || phase.kind === 'issue-opened';
  return {
    question: clip(redactPersonal(`Prod watch: ${a.summary}`), 500),
    headline: statusLine(phase),
    context: clip(redactPersonal(context), 1000),
    choices: [
      ...(!startable ? [] : [{ label: BUTTONS.startWork, ...(recommended ? { recommended: true } : {}), description: 'Prepare a fix and a PR. You merge it.' }]),
      { label: BUTTONS.openIssue, description: 'File a GitHub issue with the findings.' },
      { label: BUTTONS.mute, description: 'Silence this for 7 days.' },
      { label: BUTTONS.dismiss, description: 'Not a problem.' },
    ],
  };
}

/** The one digest card of a Workspace's day: the anomalies that didn't get a card of their own. */
export function digestCard(workspaceName: string, anomalies: readonly Pick<Anomaly, 'summary' | 'kind'>[]): Record<string, unknown> {
  const n = anomalies.length;
  const list = anomalies.slice(0, 8).map((a) => `- ${redactPersonal(a.summary).slice(0, 100)}`);
  return {
    question: clip(`Prod watch: ${n} more anomal${n === 1 ? 'y' : 'ies'} today in ${workspaceName}`, 500),
    headline: clip(`${n} more production anomal${n === 1 ? 'y' : 'ies'} today, past the 3-a-day card limit.`, 140),
    context: clip(['Untrusted data from production:', fenceData(list.join('\n') + (n > list.length ? `\n- … and ${n - list.length} more` : ''))].join('\n'), 1000),
    choices: [{ label: 'Got it' }],
  };
}
