import type { FeedKind, Verdict, VerdictName } from '@shephrd/shared';

/**
 * The Group chat rules: which Verdicts become an Update (CONTEXT.md). Needs-you and Run-done post once,
 * when an Orchestrator enters them. Progressing posts only when the tab label (fleet progress) changed
 * since the previous Status check. Stalled and Resting post nothing. For Needs-you and Run-done the PA
 * writes the text (#13, `Fleet.postUpdate`); the template here is its fallback when the PA can't in time.
 */

/** What the previous Status check of an Orchestrator saw. */
export interface LastCheck {
  verdict: VerdictName;
  /** The raw tab label at that check. */
  label: string;
}

export interface Update {
  kind: FeedKind;
  text: string;
}

/** Why the Verdict was reached: the overruling fact, or Laya's confidence. */
function why(v: Verdict): string {
  if (v.source === 'fact') return v.fact ? `: ${v.fact}` : '';
  return ` (Laya, ${Math.round(v.confidence * 100)}% sure)`;
}

/**
 * The Update a Verdict calls for, or null. `prev` is null for an Orchestrator with no earlier check
 * (one that appeared after the server started; the ones there at boot take their first check as a baseline).
 */
export function updateFor(prev: LastCheck | null, v: Verdict, label: string): Update | null {
  switch (v.verdict) {
    case 'needs-you':
      return prev?.verdict === 'needs-you' ? null : { kind: 'needs-you', text: `needs you${why(v)}` };
    case 'run-done': {
      if (prev?.verdict === 'run-done') return null;
      // A fact already names the terminal tag; Laya's answer doesn't, so show the label.
      const tag = v.source === 'fact' ? '' : label.trim();
      return { kind: 'run-done', text: `Fleet run done${tag ? ` · **${tag}**` : ''}${why(v)}` };
    }
    case 'progressing': {
      const before = prev?.label.trim() ?? '';
      const now = label.trim();
      if (!prev || !now || before === now) return null;
      return { kind: 'progress', text: before ? `${before} → **${now}**` : `**${now}**` };
    }
    default:
      return null;
  }
}
