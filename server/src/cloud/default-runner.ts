import type { SessionRunner, TabAgentKind } from '@shephrd/shared';

/**
 * Where a Session the orchestrator starts runs when it didn't say. Pure, unit-tested; `sessions.ts` `resolveRunner`
 * gathers the facts. A box that can't work (no GitHub repo to clone, a harness boxes don't run) falls back to this Mac
 * and says why; a box that is refused or fails to start is an error, never a silent local run.
 */

export interface RunnerFacts {
  /** What the caller asked for; it always wins. */
  runner?: SessionRunner;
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
}

export function chooseRunner(f: RunnerFacts): RunnerChoice {
  if (f.runner) return { runner: f.runner, note: null };
  if (!f.enabled) return { runner: 'local', note: null };
  const local = (why: string): RunnerChoice => ({ runner: 'local', note: `Instabox is on, but this runs on this machine: ${why}.` });
  if (f.harness && f.harness !== 'claude') return local(`a box runs Claude Code only, and ${f.harness} was asked for`);
  if (!f.repo) return local('the Workspace has no GitHub origin for a box to clone');
  if (!f.committed) return local('the repo has no commits yet');
  return { runner: 'cloud', note: null };
}
