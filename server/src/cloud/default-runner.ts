import { LOCAL_REASONS, LOCAL_REASON_TEXT, isLocalReason, type LocalReason, type RunnerChosenBy, type RunnerCode, type RunnerPin, type SessionRunner, type TabAgentKind } from '@shephrd/shared';

/**
 * Where a Session the orchestrator starts runs. Pure, unit-tested; `sessions.ts` `resolveRunner` gathers the facts.
 * Runner order (`packages/shared/src/runner-policy.ts`): Instabox first; `runner: 'local'` only with a
 * `localReason` from `LOCAL_REASONS`, else it is moved to Instabox (`rerouted`, with a note); then the Workspace's pin
 * (`local` / `cloud`) → auto (Instabox on: a box when it can run there, else this machine). A box that can't work (no GitHub repo to clone, a
 * harness boxes don't run) falls back to this machine and says why (`server-fallback`); a box that is refused or fails to
 * start is an error, never a silent local run. Every decision carries `{reason, chosenBy}`.
 */

export interface RunnerFacts {
  /** What the caller asked for; it always wins. */
  runner?: SessionRunner;
  /** The caller's one-line reason for `runner` (the Workspace agent must give one). */
  reason?: string;
  /** Why `runner: 'local'` is allowed (`LOCAL_REASONS`); without one an explicit local request goes to Instabox. */
  localReason?: LocalReason | string;
  /** The cloud caps refused a box (a 429 at the start): set only through `capacityFallback`. */
  atCapacity?: boolean;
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
  /** The reason as a fixed code (`RunnerCode`), stored on the Session and shown on its row. */
  code: RunnerCode;
}

const INSTABOX_OFF = 'Instabox unavailable (turned off in Settings)';
const AT_CAPACITY = 'Instabox at capacity';

/** Whether a box can run this Session: the reason it can't, or null. */
function boxBlocker(f: RunnerFacts): string | null {
  if (f.harness && f.harness !== 'claude') return `a box runs Claude Code only, and ${f.harness} was asked for`;
  if (!f.repo) return 'the Workspace has no GitHub origin for a box to clone';
  if (!f.committed) return 'the repo has no commits yet';
  return null;
}

/** What a start that the cloud caps refused (429) runs as instead: this machine, "Instabox at capacity". The one place `atCapacity` is set. */
export const capacityFallback = (): RunnerChoice => chooseRunner({ enabled: true, repo: 'any', committed: true, atCapacity: true });

export function chooseRunner(f: RunnerFacts): RunnerChoice {
  let moved: string | null = null;
  if (f.runner === 'cloud') return { runner: 'cloud', note: null, reason: f.reason?.trim() || 'the Workspace agent chose Instabox', chosenBy: 'workspace-agent', code: 'default' };
  if (f.runner === 'local') {
    if (isLocalReason(f.localReason)) {
      const detail = f.reason?.trim();
      return { runner: 'local', note: null, reason: `${LOCAL_REASON_TEXT[f.localReason]}${detail ? `: ${detail}` : ''}`, chosenBy: 'workspace-agent', code: f.localReason };
    }
    moved = `runner: 'local' needs a localReason from ${LOCAL_REASONS.join(', ')}${f.localReason ? ` ("${String(f.localReason).slice(0, 60)}" is not one)` : ''}, so this was sent to Instabox. Needs local files is not a reason: put that evidence in the brief.`;
  }
  const c = place(f);
  if (!moved) return c;
  // Rerouted: Instabox if a box can take it; otherwise the server's own fallback stands (and says why).
  return { ...c, note: `${moved}${c.runner === 'local' ? ` It still runs on this machine: ${c.reason}.` : ''}`, code: c.runner === 'cloud' ? 'rerouted' : c.code };
}

/** Pin → auto, with Instabox first; every local result carries the reason it is local. */
function place(f: RunnerFacts): RunnerChoice {
  const pin = f.pin ?? 'auto';
  if (pin === 'local') return { runner: 'local', note: null, reason: 'this Workspace runs new Sessions on this machine', chosenBy: 'workspace-default', code: 'pinned' };
  const off = (note: string | null): RunnerChoice => ({ runner: 'local', note, reason: INSTABOX_OFF, chosenBy: pin === 'cloud' ? 'server-fallback' : 'global-default', code: 'instabox-unavailable' });
  if (!f.enabled) return off(pin === 'cloud' ? `This Workspace is set to Instabox, but this runs on this machine: ${INSTABOX_OFF}.` : null);
  if (f.atCapacity) return { runner: 'local', note: `Instabox is at capacity, so this runs on this machine.`, reason: AT_CAPACITY, chosenBy: 'server-fallback', code: 'instabox-at-capacity' };
  const why = boxBlocker(f);
  if (why) return { runner: 'local', note: `${pin === 'cloud' ? 'This Workspace is set to Instabox' : 'Instabox is on'}, but this runs on this machine: ${why}.`, reason: why, chosenBy: 'server-fallback', code: 'box-blocked' };
  return { runner: 'cloud', note: null, reason: pin === 'cloud' ? 'this Workspace runs new Sessions on Instabox' : 'Instabox first', chosenBy: pin === 'cloud' ? 'workspace-default' : 'global-default', code: 'default' };
}
