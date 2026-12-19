import { LOCAL_REASONS, isLocalReason } from '@shephrd/shared';
import type { RunnerChosenBy, SessionOutcome, SessionRunner, TabAgentKind } from '@shephrd/shared';

/**
 * Where a Worker runs when `spawn_worker` didn't say: on an Instabox box whatever its Project's own runner is (a local
 * Session no longer keeps its Workers on this machine). Pure, unit-tested; `hierarchy/workers.ts` gathers the facts.
 * The reason a Worker lands locally is stamped on its pane (`shephrd_runner_note`) and shown in the Session tab.
 *
 * - An explicit `runner: cloud` wins (an error rather than a fallback). `runner: local` needs a `localReason` from
 *   `LOCAL_REASONS`; without one the Worker goes through the usual rules below, and the note says so.
 * - Instabox off, no GitHub repo for a box to clone, or a harness boxes don't run (Claude Code only): local, with why.
 * - Apple work (a Swift/Xcode build, test or simulator run, or an edit to Swift that implies one: `appleWork`) needs NoMac.
 *   Every box gets it when this machine has a NoMac key (`nomac.ts`: saved as an Instabox Secret at box start); with no
 *   key, that Worker stays local, and the note quotes the words that made it Apple work.
 * - The caps and a failing box start are decided later, at the start itself (`startCloudWorker`): the Worker falls back
 *   to local with that error as the reason.
 */
export interface WorkerRunnerFacts {
  /** What the caller asked for. */
  runner?: SessionRunner;
  /** Why `runner: local` is allowed (`LOCAL_REASONS`). */
  localReason?: string;
  /** Settings → Instabox. */
  enabled: boolean;
  /** The Workspace's GitHub `owner/repo`, or null. */
  repo: string | null;
  /** The harness the Worker will run on (the `worker` setting); boxes run Claude Code. */
  harness: TabAgentKind;
  /** The task builds, tests or runs Swift/Xcode/simulator work (`appleWork`). */
  apple: boolean;
  /** The words that made it Apple work (`AppleVerdict.evidence`), quoted in the local note. */
  appleEvidence?: string | null;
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
  if (f.runner === 'cloud') return { runner: 'cloud', note: null, chosenBy: 'workspace-agent' };
  if (f.runner === 'local' && isLocalReason(f.localReason)) return { runner: 'local', note: `local on purpose (${f.localReason})`, chosenBy: 'workspace-agent' };
  if (f.runner === 'local') {
    const c = chooseWorkerRunner({ ...f, runner: undefined });
    const moved = `runner: 'local' needs a localReason from ${LOCAL_REASONS.join(', ')}, so this was sent to Instabox`;
    return c.runner === 'cloud' ? { ...c, note: `${moved}.` } : { ...c, note: `${moved}, but it still runs on this machine: ${c.note}` };
  }
  const local = (why: string): WorkerRunnerChoice => ({ runner: 'local', note: why, chosenBy: 'server-fallback' });
  if (!f.enabled) return local('Instabox unavailable (turned off in Settings)');
  if (!f.repo) return local('the Workspace has no GitHub origin for a box to clone');
  if (f.harness !== 'claude') return local(`a box runs Claude Code only, and the Worker harness is ${f.harness}`);
  if (f.apple && !f.nomacInBoxes) return local(`Swift/Xcode work needs NoMac${f.appleEvidence ? ` (${quoteEvidence(f.appleEvidence)})` : ''}, and boxes have no NoMac key (not signed in here, or its Instabox Secret could not be saved)`);
  return { runner: 'cloud', note: null, chosenBy: 'global-default' };
}

/**
 * Whether a task is Apple work, and the words that made it so. NoMac is only for building, testing or running Swift/Xcode/
 * simulator work: research, planning, server TypeScript, docs, reading Swift and UI review run on Linux. A bare `mac/` or
 * `mobile/` path, `.swift`, `Package.swift` or the word "Swift" is not enough. Per clause (split on . ! ? ; : and newlines),
 * the first of these wins:
 *
 * - `command`: a toolchain command (`swift build|test|run|package`, `swiftc`, `xcodebuild`, `xcrun`, `simctl`, `xcodegen`,
 *   `nomac run`, `nomac-run.sh`).
 * - `intent`: a build/test/run/screenshot verb within 6 words of an Apple target (Swift, SwiftUI, Xcode, the simulator,
 *   iOS, iPhone, macOS, TestFlight, the Mac app, a `mac/` or `mobile/` path, a `.swift` file), either order.
 * - `edit`: a change verb up to 4 words before Swift source (a `.swift` file, a `mac/` or `mobile/` folder, "Swift",
 *   "SwiftUI", "Codable"): the repo runs `swift build` before any commit that touches it.
 *
 * A match is skipped when a negation sits just before it ("do not build", "Swift can't be built", "no builds") or its
 * clause is conditional ("`swift build` in mac/ if you touch it"). A `plan` or `answer` Session never needs NoMac.
 */
export interface AppleVerdict {
  apple: boolean;
  /** The matched words, as written (at most 80 characters); null when it isn't Apple work. */
  evidence: string | null;
  rule: 'command' | 'intent' | 'edit' | 'asked' | null;
}

const NOT_APPLE: AppleVerdict = { apple: false, evidence: null, rule: null };
const SWIFT_SUBCOMMANDS = new Set(['build', 'test', 'run', 'package']);
const COMMANDS = new Set(['swiftc', 'xcodebuild', 'xcrun', 'simctl', 'xcodegen', 'nomac-run', 'nomac-run.sh']);
const RUN_VERBS = new Set(['build', 'builds', 'building', 'built', 'rebuild', 'compile', 'compiles', 'compiling', 'compiled', 'test', 'testing', 'tested', 'run', 'runs', 'running', 'launch', 'launches', 'launching', 'launched', 'screenshot', 'screenshots', 'screenshotting', 'record', 'recording', 'boot', 'booting', 'install', 'installing', 'archive', 'archiving', 'upload', 'uploading']);
const EDIT_VERBS = new Set(['edit', 'edits', 'editing', 'change', 'changing', 'fix', 'fixing', 'modify', 'modifying', 'implement', 'implementing', 'add', 'adding', 'refactor', 'refactoring', 'update', 'updating', 'write', 'writing', 'rewrite', 'rename', 'delete', 'remove']);
const APPLE_WORDS = new Set(['swift', 'swiftui', 'xcode', 'simulator', 'simulators', 'ios', 'iphone', 'ipad', 'macos', 'testflight']);
const SWIFT_WORDS = new Set(['swift', 'swiftui', 'codable']);
const NEGATIONS = new Set(['no', 'not', 'never', 'without', 'nor', "don't", 'dont', "doesn't", "can't", 'cannot', "won't", "shouldn't", "mustn't", "isn't", 'avoid', 'skip']);
const CONDITIONALS = new Set(['if', 'unless']);
const INTENT_WINDOW = 6;
const EDIT_WINDOW = 4;

const norm = (t: string) => t.toLowerCase().replace(/[’‘]/g, "'").replace(/^[\s`'"“”(\[{<*_]+|[\s`'"“”)\]}>*_,!?.:;]+$/g, '').replace(/^\.\//, '');
const appPath = (t: string) => /^(?:mac|mobile)\//.test(t);
/** A `mac/` or `mobile/` folder or Swift file (not a script, doc or config in there). */
const swiftPath = (t: string) => /\.swift(?::[\d-]+)?$/.test(t) || (appPath(t) && !/\.[a-z]+(?::[\d-]+)?$/.test(t.replace(/\/$/, '')));

function appleTarget(toks: string[], i: number): boolean {
  const t = toks[i]!;
  if (appPath(t) || /\.swift(?::[\d-]+)?$/.test(t)) return true;
  if (t === 'mac' || t === "mac's") return /^apps?(?:'s)?$/.test(toks[i + 1] ?? '');
  return t.split('/').some((p) => APPLE_WORDS.has(p));
}
const swiftTarget = (toks: string[], i: number) => swiftPath(toks[i]!) || toks[i]!.split('/').some((p) => SWIFT_WORDS.has(p));

function negated(toks: string[], i: number): boolean {
  for (let k = Math.max(0, i - 2); k < i; k++) if (NEGATIONS.has(toks[k]!)) return true;
  return false;
}

function clauseVerdict(raw: string[]): AppleVerdict | null {
  const toks = raw.map(norm);
  if (toks.some((t) => CONDITIONALS.has(t))) return null;
  const said = (a: number, b: number) => {
    const words = raw.slice(Math.min(a, b), Math.max(a, b) + 1).map((w) => w.replace(/^[`'"“”(\[*]+|[`'"“”)\]*,.:;]+$/g, '')).join(' ');
    return words.length > 80 ? `${words.slice(0, 79)}…` : words;
  };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const cmd = (t === 'swift' && SWIFT_SUBCOMMANDS.has(toks[i + 1] ?? '')) || (t === 'nomac' && toks[i + 1] === 'run') ? i + 1 : COMMANDS.has(t) || t.endsWith('/nomac-run.sh') ? i : -1;
    if (cmd >= 0 && !negated(toks, i)) return { apple: true, evidence: said(i, cmd), rule: 'command' };
  }
  for (let i = 0; i < toks.length; i++) {
    if (!RUN_VERBS.has(toks[i]!) || negated(toks, i)) continue;
    for (let d = 1; d <= INTENT_WINDOW; d++) {
      for (const j of [i + d, i - d]) if (j >= 0 && j < toks.length && appleTarget(toks, j)) return { apple: true, evidence: said(i, j + (toks[j] === 'mac' ? 1 : 0)), rule: 'intent' };
    }
  }
  for (let i = 0; i < toks.length; i++) {
    if (!EDIT_VERBS.has(toks[i]!) || negated(toks, i)) continue;
    for (let j = i + 1; j <= i + EDIT_WINDOW && j < toks.length; j++) if (swiftTarget(toks, j)) return { apple: true, evidence: said(i, j), rule: 'edit' };
  }
  return null;
}

/** Whether a task is Apple work, from its title and the user's own words (never a composed brief), with the evidence. */
export function appleWork(title: string, text: string, outcome?: SessionOutcome): AppleVerdict {
  if (outcome === 'plan' || outcome === 'answer') return NOT_APPLE;
  for (const clause of `${title}\n${text}`.split(/(?:[.!?;:](?=\s|$)|\n)+/)) {
    const raw = clause.split(/\s+/).filter(Boolean);
    const v = raw.length ? clauseVerdict(raw) : null;
    if (v) return v;
  }
  return NOT_APPLE;
}

/** `appleWork`, unless the caller said so itself (`needsMac` on `spawn_session`, `start_project` or `spawn_worker`). */
export function macVerdict(asked: boolean | undefined, title: string, text: string, outcome?: SessionOutcome): AppleVerdict {
  if (asked === true) return { apple: true, evidence: 'needsMac: true', rule: 'asked' };
  if (asked === false) return { ...NOT_APPLE, rule: 'asked' };
  return appleWork(title, text, outcome);
}

/**
 * `needsMac: true` is only believed when `appleWork` agrees (the runner order: NoMac only for Swift/Xcode builds, tests and
 * simulator runs). The refusal, or null. `false` and unset are never refused.
 */
export function needsMacRefusal(asked: boolean | undefined, title: string, text: string, outcome?: SessionOutcome): string | null {
  if (asked !== true || appleWork(title, text, outcome).apple) return null;
  const why = outcome === 'plan' || outcome === 'answer' ? `a ${outcome} Session never needs NoMac` : 'nothing in the title or brief is a Swift/Xcode build, test or simulator run';
  return `needsMac: true was refused: ${why}. NoMac is only for Swift/Xcode builds, tests and simulator runs: a toolchain command (swift build|test|run, xcodebuild, xcrun, simctl, xcodegen, nomac run), a build/test/run/screenshot verb near Swift, Xcode, the simulator, iOS or the Mac app, or an edit to Swift source. Reading Swift, research, planning, server TypeScript and docs run on Linux. Pass needsMac: false (or leave it out), or say in the brief what it builds or tests.`;
}

/** Whether a Worker's task builds, tests or runs Swift/Xcode/simulator work (`appleWork`). */
export const isAppleWork = (title: string, brief: string, outcome?: SessionOutcome) => appleWork(title, brief, outcome).apple;

/** The evidence as the refusal and the local note quote it. */
export const quoteEvidence = (evidence: string) => (evidence === 'needsMac: true' ? 'asked for with needsMac: true' : `it says "${evidence}"`);

/** Loosely, whether a brief mentions the Apple apps at all: only to add the NoMac how-to to a Worker's brief, never to gate. */
export const mentionsApple = (text: string) => /(?:\bswift(?:ui)?\b|\bxcode|\bsimulator\b|\.swift\b|(?:^|[\s`'"(])(?:mac|mobile)\/)/i.test(text);
