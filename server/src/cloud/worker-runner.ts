import type { RunnerChosenBy, SessionRunner, TabAgentKind } from '@shephrd/shared';

/**
 * Where a Worker runs when `spawn_worker` didn't say: on an Instabox box whatever its Project's own runner is (a local
 * Session no longer keeps its Workers on this machine). Pure, unit-tested; `hierarchy/workers.ts` gathers the facts.
 * The reason a Worker lands locally is stamped on its pane (`shephrd_runner_note`) and shown in the Session tab.
 *
 * - An explicit `runner` always wins (`local` is the per-Worker override; `cloud` errors rather than falling back).
 * - Instabox off, no GitHub repo for a box to clone, or a harness boxes don't run (Claude Code only): local, with why.
 * - Apple work (Swift builds/tests/simulator under `mac/` or `mobile/`) needs NoMac. Every box gets it when this
 *   machine has a NoMac key (`nomac.ts`: saved as an Instabox Secret at box start); with no key, that Worker stays local.
 * - The caps and a failing box start are decided later, at the start itself (`startCloudWorker`): the Worker falls back
 *   to local with that error as the reason.
 */
export interface WorkerRunnerFacts {
  /** What the caller asked for. */
  runner?: SessionRunner;
  /** Settings → Instabox. */
  enabled: boolean;
  /** The Workspace's GitHub `owner/repo`, or null. */
  repo: string | null;
  /** The harness the Worker will run on (the `worker` setting); boxes run Claude Code. */
  harness: TabAgentKind;
  /** The task touches Swift/Xcode/simulator work. */
  apple: boolean;
  /** Boxes get NoMac: this machine's key is saved as an Instabox Secret (`nomac.ts` `syncNomacSecret`). */
  nomacInBoxes: boolean;
}

export interface WorkerRunnerChoice {
  runner: SessionRunner;
  /** Why it runs locally although Instabox is the default; null when it is on a box, or the caller chose. */
  note: string | null;
  /** Who decided: the caller (`workspace-agent`), a fallback (`server-fallback`, with `note` as the reason), or the default. */
  chosenBy: RunnerChosenBy;
}

export function chooseWorkerRunner(f: WorkerRunnerFacts): WorkerRunnerChoice {
  if (f.runner) return { runner: f.runner, note: f.runner === 'local' ? 'forced local (runner: local)' : null, chosenBy: 'workspace-agent' };
  const local = (why: string): WorkerRunnerChoice => ({ runner: 'local', note: why, chosenBy: 'server-fallback' });
  if (!f.enabled) return local('Instabox is off (Settings → Instabox)');
  if (!f.repo) return local('the Workspace has no GitHub origin for a box to clone');
  if (f.harness !== 'claude') return local(`a box runs Claude Code only, and the Worker harness is ${f.harness}`);
  if (f.apple && !f.nomacInBoxes) return local('Swift/Xcode work needs NoMac, and boxes have no NoMac key (not signed in here, or its Instabox Secret could not be saved)');
  return { runner: 'cloud', note: null, chosenBy: 'global-default' };
}

const APPLE_RE = /(?:\bswift(?:ui|c| build| test|pm)?\b|\bxcode(?:build|gen)?\b|\bsimulator\b|\bsimctl\b|\.swift\b|\bPackage\.swift\b|(?:^|[\s`'"(])(?:mac|mobile)\/)/i;

/** Whether a Worker's task touches the Mac/iPhone apps' Swift code, builds, tests or screenshots. */
export const isAppleWork = (title: string, brief: string) => APPLE_RE.test(`${title}\n${brief}`);
