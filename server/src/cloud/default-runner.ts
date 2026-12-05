import type { RunnerChosenBy, RunnerPin, SessionRunner, TabAgentKind } from '@shephrd/shared';

/**
 * Where a Session the orchestrator starts runs. Pure, unit-tested; `sessions.ts` `resolveRunner` gathers the facts.
 * Precedence: what the Workspace agent asked for (with its one-line reason) → the Workspace's pin (`local` / `cloud`) →
 * auto (Instabox on: a box when it can run there, else this machine). A box that can't work (no GitHub repo to clone, a
 * harness boxes don't run) falls back to this machine and says why (`server-fallback`); a box that is refused or fails to
 * start is an error, never a silent local run. Every decision carries `{reason, chosenBy}`.
 */

export interface RunnerFacts {
  /** What the caller asked for; it always wins. */
  runner?: SessionRunner;
  /** The caller's one-line reason for `runner` (the Workspace agent must give one). */
  reason?: string;
  /** The Workspace's pinned default; absent is `auto`. */
  pin?: RunnerPin;
  /** A harness the caller named (the configured default is not a choice: boxes run Claude Code). */
  harness?: TabAgentKind;
  /** Settings → Instabox: run every Session in a box. */
  enabled: boolean;
  /** The Workspace's GitHub `owner/repo`, or null. */
  repo: string | null;
  /** Whether the repo has a commit to branch from. */
  committed: boolean;
}

export interface RunnerChoice {
  runner: SessionRunner;
  /** Why Instabox is on but this one runs locally; null otherwise. */
  note: string | null;
  /** Why it runs where it does, one line. */
  reason: string;
  chosenBy: RunnerChosenBy;
}

/** Whether a box can run this Session: the reason it can't, or null. */
function boxBlocker(f: RunnerFacts): string | null {
  if (f.harness && f.harness !== 'claude') return `a box runs Claude Code only, and ${f.harness} was asked for`;
  if (!f.repo) return 'the Workspace has no GitHub origin for a box to clone';
  if (!f.committed) return 'the repo has no commits yet';
  return null;
}

export function chooseRunner(f: RunnerFacts): RunnerChoice {
  if (f.runner) return { runner: f.runner, note: null, reason: f.reason?.trim() || `the Workspace agent chose ${f.runner === 'cloud' ? 'Instabox' : 'this machine'}`, chosenBy: 'workspace-agent' };
  const pin = f.pin ?? 'auto';
  if (pin === 'local') return { runner: 'local', note: null, reason: 'this Workspace runs new Sessions on this machine', chosenBy: 'workspace-default' };
  if (pin === 'cloud') {
    const why = f.enabled ? boxBlocker(f) : 'Instabox is off (Settings → Instabox)';
    if (why) return { runner: 'local', note: `This Workspace is set to Instabox, but this runs on this machine: ${why}.`, reason: why, chosenBy: 'server-fallback' };
    return { runner: 'cloud', note: null, reason: 'this Workspace runs new Sessions on Instabox', chosenBy: 'workspace-default' };
  }
  if (!f.enabled) return { runner: 'local', note: null, reason: 'Instabox is off, so Sessions run on this machine', chosenBy: 'global-default' };
  const why = boxBlocker(f);
  if (why) return { runner: 'local', note: `Instabox is on, but this runs on this machine: ${why}.`, reason: why, chosenBy: 'server-fallback' };
  return { runner: 'cloud', note: null, reason: 'Instabox is the default', chosenBy: 'global-default' };
}
