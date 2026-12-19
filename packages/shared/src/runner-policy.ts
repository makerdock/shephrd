/**
 * Where work runs, in this order (playbook rule pbc_52bb2b94, enforced on the server in `server/src/cloud/default-runner.ts`):
 * 1. Instabox first, for every Session and fleet agent.
 * 2. Local second, only with one of the reasons below (or when a box can't run it, or is down or full).
 * 3. NoMac only for Swift/Xcode builds, tests and simulator runs (`appleWork`).
 * The tool descriptions and the `docs/API.md` block are generated from this file (`scripts/runner-docs.ts`).
 */

/** What an agent may give as `localReason` with `runner: 'local'`. "Needs local files" is not one: that evidence goes in the brief. */
export const LOCAL_REASONS = ['local-only-secret', 'instabox-unavailable', 'instabox-at-capacity', 'user-asked'] as const;
export type LocalReason = (typeof LOCAL_REASONS)[number];

export const LOCAL_REASON_TEXT: Record<LocalReason, string> = {
  'local-only-secret': 'the work needs a secret that exists only on this machine',
  'instabox-unavailable': 'Instabox is down, not signed in, or turned off in Settings',
  'instabox-at-capacity': 'Instabox is at capacity (the cloud caps refuse a box)',
  'user-asked': 'the user asked for this machine',
};

/** The short label a row shows for a code. */
export const RUNNER_CODE_LABEL = {
  'local-only-secret': 'Local-only secret',
  'instabox-unavailable': 'Instabox unavailable',
  'instabox-at-capacity': 'Instabox at capacity',
  'user-asked': 'User asked',
  default: 'Instabox first',
  pinned: 'Workspace setting',
  'box-blocked': 'Box can’t run it',
  rerouted: 'Moved to Instabox',
} as const;

/** `runnerCode` on a Session: why it runs where it does, as a fixed code (`shephrd_runner_code` stamp). */
export type RunnerCode = keyof typeof RUNNER_CODE_LABEL;
export const RUNNER_CODES = Object.keys(RUNNER_CODE_LABEL) as RunnerCode[];

export const isLocalReason = (v: unknown): v is LocalReason => typeof v === 'string' && (LOCAL_REASONS as readonly string[]).includes(v);
export const isRunnerCode = (v: unknown): v is RunnerCode => typeof v === 'string' && v in RUNNER_CODE_LABEL;

/** The one rule text: tool descriptions and docs/API.md both render from this. */
export function runnerOrderText(): string {
  return [
    'Where it runs, in this order: Instabox first for every Session and fleet agent; local second, only when Instabox is down or at capacity, or the work cannot be done from a cloud box; NoMac only for Swift/Xcode builds, tests and simulator runs.',
    `\`runner: 'local'\` needs a \`localReason\`: ${LOCAL_REASONS.map((r) => `\`${r}\` (${LOCAL_REASON_TEXT[r]})`).join('; ')}. Without one, the Session is moved to Instabox and \`runnerNote\` says so. "Needs local files" is not a reason: put that evidence in the brief.`,
    'A box that cannot run the work (a non-Claude harness, no GitHub origin, no commits) or is full falls back to this machine on its own, with the reason recorded.',
  ].join(' ');
}
