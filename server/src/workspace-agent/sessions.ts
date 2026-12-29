import { recordClosedAs, recordOpened, resolveShortName } from '../store/session-records.ts';
import { TODO_WORKFLOW } from './todo-brief.ts';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isLocalReason } from '@shephrd/shared';
import type { RunnerCode, RunnerChosenBy, ClosePreview, ClosedSession, CloseSessionResult, Orchestrator, RequestRecord, SessionOutcome, SessionRunner, TabAgentKind, TriageDecision, WorkKind, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { HerdrError, type PromptDelivery, closePane, closeTab, createTab, deliverWhenReady, getPane, getSnapshot, readPane, removeWorktree, sendKeys, stampPane, startAgent } from '../herdr/client.ts';
import { TOOL_LAUNCH_WAIT_MS, promptPane } from '../cloud/prompt.ts';
import { locateOptions } from '../prompts/answer.ts';
import { BRANCH_TOKEN, KIND_TOKEN, OUTCOME_TOKEN, PARENT_TOKEN, REQUEST_TOKEN, RUNNER_BY_TOKEN, RUNNER_CODE_TOKEN, RUNNER_REASON_TOKEN, SHORT_NAME_TOKEN } from '../herdr/model.ts';
import { DECISION_LINE, OUTCOME_BRIEF, deliverNote, outcomeFooter } from './outcomes.ts';
import { visualProofBrief } from './visual-proof.ts';
import { SECRET_LINE } from '../secrets/help.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { type UnsavedFacts, describeUnsaved, previewFacts, summaryPrompt, withSummary } from '../tabs/close-preview.ts';
import { getRequest, linkPr, listRequests, newRequest, remember, saveRequest } from './ledger.ts';
import { openWork } from './background-work.ts';
import { pendingSend, pendingSends, queueSend } from './session-sends.ts';
import { PLAN_FIRST_NOTE, intakeGate, markDispatched } from './intake.ts';
import { finishPlan } from './plan-registry.ts';
import { enrichPrompt, withEnrichment } from './enrich.ts';
import { SpawnTimer } from './spawn-timing.ts';
import { sessionMemoryBlock } from '../memory/inject.ts';
import { markActed, stillRunning } from './phase.ts';
import { recordClosed, setWorktreeKept, unrecordClosed } from './archive.ts';
import { branchPrs, requestsOfTab } from './request-settle.ts';
import { isUnder, linkedWorktree, oneWorktreeAdd, real } from '../worktrees/git.ts';
import { isSessionWorktree, retire, withWorktrees } from '../worktrees/retire.ts';
import { readHarnessSettings } from '../settings.ts';
import type { Activity } from './activity.ts';
import { askHaiku } from './cheap-model.ts';
import { firstMessageArgs, launchArgs, rolePreamble, setupWarning, trustWorktreeFolder, unattendedArgs, writePromptFile } from '../hierarchy/harness.ts';
import { armSession } from './liveness.ts';
import { recordSpawn } from './session-starts.ts';
import { closedPrsOf, openedPrUrls } from './session-prs.ts';
import { cachedPr } from './attention.ts';
import { prInScope, workspaceRepos } from './scope.ts';
import { closingScratch } from '../scratch/live.ts';
import { hasCommits, refuseWorkspaceRoot } from '../worktrees/primary-guard.ts';
import { inFlightFor, inFlightNote } from '../handoff/store.ts';
import { CLOUD_FOOTER, closeCloud, cloudActed, cloudAgentGone, spawnCloud } from '../cloud/session.ts';
import { macVerdict } from '../cloud/worker-runner.ts';
import { originDefault, originRepo } from '../cloud/repo.ts';
import { type RunnerChoice, chooseRunner } from '../cloud/default-runner.ts';
import { readRunnerPin } from '../workspaces/runner-pin.ts';
import { readInstaboxPrefs } from '../cloud/prefs.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { READ_BYTES, untrustedBlock } from '../untrusted.ts';

/**
 * Sessions: the herdr work the Workspace agent spawns, routes to and closes. A Session is a new tab in its Workspace's own
 * herdr workspace, running Claude Code (or another harness) in a git worktree on its own branch (`feat/…` or `fix/…`,
 * from the Workspace agent's feature/bug call), stamped `shephrd_parent` / `shephrd_request` / `shephrd_branch` /
 * `shephrd_kind`, which makes it a Project of the Workspace in the model. A repo with no commits has nothing to branch
 * from, so there the Session runs in the primary checkout and commits nothing until you say so. Otherwise the primary
 * checkout and main are never written to.
 *
 * Older Sessions were their own herdr worktree workspaces (`herdr worktree create`); closing one still removes that.
 */

const exec = promisify(execFile);
/** `exec`, with every `git worktree add` waiting its turn (worktrees/git.ts). */
const run = (cmd: string, args: string[], opts: { timeout?: number } = {}) => {
  const go = () => exec(cmd, args, { ...opts, encoding: 'utf8' });
  return args.includes('worktree') && args.includes('add') ? oneWorktreeAdd(go) : go();
};

/** What each Session's first prompt ends with, so it reports back. (The `pr` outcome's footer; `outcomeFooter` in outcomes.ts has every outcome's.) */
export const REPORTING_FOOTER = [
  '',
  '---',
  'You are a Session started by the Workspace agent in Shephrd, in your own git worktree and branch. Work only here; never touch main or the primary checkout.',
  'Report back with the shephrd MCP tool `report_to_workspace` (if you have it) when you start, when you are blocked on a decision, when you open a PR, and when you are done. Shephrd also tells the Workspace agent when you go idle or blocked.',
  DECISION_LINE,
  SECRET_LINE,
  'When the work is delivered, end with a short summary of what changed and where (branch, PR).',
].join('\n');

/** The footer for a Session in a repo with no commits: it shares the primary checkout, so it must not commit on its own. */
const NO_COMMITS_FOOTER = [
  '',
  '---',
  'You are a Session started by the Workspace agent in Shephrd. This repository has no commits yet, so there was nothing to branch from: you are working in the primary checkout, possibly beside other Sessions. Make your changes but do not commit, and do not create branches; say in your summary which files you changed so the user can make the first commit.',
  'Report back with the shephrd MCP tool `report_to_workspace` (if you have it) when you start, when you are blocked on a decision, and when you are done. Shephrd also tells the Workspace agent when you go idle or blocked.',
  DECISION_LINE,
  SECRET_LINE,
].join('\n');

/** How a Session should approach its work, by the Workspace agent's feature/bug call. Goes before the refined prompt. */
export const KIND_BRIEF: Record<WorkKind, string> = {
  bug: 'Type: bug fix. Reproduce the bug first and say how you reproduced it. Find the root cause instead of patching the symptom, fix it, add a regression test where the project has tests, verify the fix, and open a PR titled `fix: …`.',
  feature: 'Type: feature. Restate the goal and acceptance criteria in a line or two, build it in small verified steps, check it end to end, and open a PR titled `feat: …`. If it turns out to be several independent tickets, plan it with fleet-planner and run it with fleet-dispatch. Fleet steps that are not destructive (reviews, subagent fan-outs, test and build runs, ticket-PR merges into a fleet root branch) need no approval; only merge to main, a production deploy, creating a repository and destructive prompts go to the user.',
};

/**
 * The brief a Session starts with: a `pr` Session gets its feature/bug `KIND_BRIEF` (build, verify, open a PR) and the
 * visual-proof rule (visual-proof.ts: media the user can see on its report and PR); a plan/ops/answer Session gets its
 * outcome's own (`OUTCOME_BRIEF`: what to deliver, and that no PR is expected), with no media required. Every brief ends
 * with the todo workflow (todo-brief.ts).
 */
export const briefFor = (kind: WorkKind, outcome: SessionOutcome = 'pr') => `${outcome === 'pr' ? `${KIND_BRIEF[kind]}\n${visualProofBrief(kind)}` : OUTCOME_BRIEF[outcome]}\n${TODO_WORKFLOW}`;

const slugify = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'task';

/** The remote default branch to cut Sessions from (`origin/main`), else the local HEAD. */
async function baseRef(root: string): Promise<string> {
  try {
    await run('git', ['-C', root, 'fetch', '--quiet', 'origin'], { timeout: 30_000 });
  } catch {
    // Offline or no remote: cut from what is local.
  }
  try {
    const { stdout } = await run('git', ['-C', root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { timeout: 5000 });
    if (stdout.trim()) return stdout.trim();
  } catch {
    // No origin/HEAD.
  }
  return 'HEAD';
}

/** Agent names a start is using right now: herdr's snapshot shows one only once its agent is up. */
const startingNames = new Set<string>();

/**
 * `name`, or the next free one when a start running beside this one has it: both read the same snapshot, and herdr refuses
 * a name that is taken. No await between the look and the claim.
 */
async function claimName(name: string): Promise<string> {
  let free = name;
  if (startingNames.has(name)) {
    const snap = await getSnapshot();
    const beside = [...startingNames].map((n) => ({ name: n }) as (typeof snap.agents)[number]);
    free = freeAgentName(name.replace(/-\d+$/, ''), { ...snap, agents: [...snap.agents, ...beside] });
  }
  startingNames.add(free);
  return free;
}

/**
 * A new workspace's shell takes a moment to come up; herdr refuses `agent.start` until it has (`agent_pane_busy`, "not an
 * available shell"). `name` is changed when another start is using it (`claimName`).
 */
export async function startWhenShellReady(paneId: string, kind: TabAgentKind | string, name: string, args: string[] = []) {
  const mine = await claimName(name);
  try {
    for (let i = 0; ; i++) {
      try {
        return await startAgent(paneId, kind, mine, 60_000, args);
      } catch (err) {
        if (i >= 20 || (err as HerdrError).code !== 'agent_pane_busy') throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  } finally {
    startingNames.delete(mine);
  }
}

/**
 * The folder-trust menus, by harness: the options as listed and which one trusts. Claude Code: "No, exit" / "Yes, I
 * trust this folder"; Codex: "Trust and continue" / "Quit"; Devin: "Yes, trust" / "No, exit".
 */
const TRUST_MENUS: { labels: string[]; yes: number }[] = [
  { labels: ['No, exit', 'Yes, I trust this folder'], yes: 1 },
  { labels: ['Trust and continue', 'Quit'], yes: 0 },
  { labels: ['Yes, trust', 'No, exit'], yes: 0 },
];
/** The question each harness asks: Claude Code and Codex "trust this folder", Devin "trust the authors of this directory". */
const TRUST_QUESTION = /trust this folder|trust the authors of this directory/i;

/**
 * Whether the trust screen names our own worktree: its basename is on screen and the full path is — in either
 * spelling, since Devin shortens a path under your home to `~/…`.
 */
export function trustNamesPath(screen: string, worktreePath: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, '');
  const home = os.homedir();
  const spellings = [worktreePath, worktreePath.startsWith(`${home}/`) ? `~/${worktreePath.slice(home.length + 1)}` : null];
  return screen.includes(worktreePath.split('/').slice(-1)[0]!) && spellings.some((p) => p != null && squash(screen).includes(squash(p)));
}

/**
 * Claude Code, Codex and Devin ask whether to trust a folder they haven't seen, and a Session's worktree is always new. It is
 * a checkout of your own repo that Shephrd just made, so its prompt is answered "Yes" — only when the prompt names that
 * exact path. (herdr's `trust_repository` is herdr's own repo trust and doesn't reach the agent.) Watches for 60 s.
 * Codex's other startup question (reviewing new hooks) is the user's to answer and is left on screen.
 */
export function acceptOwnWorktreeTrust(paneId: string, worktreePath: string) {
  const deadline = Date.now() + 60_000;
  const tick = async () => {
    const screen = await readPane(paneId, 40).catch(() => '');
    if (TRUST_QUESTION.test(screen) && trustNamesPath(screen, worktreePath)) {
      const menu = TRUST_MENUS.map((m) => ({ m, where: locateOptions(screen, m.labels) })).find((x) => x.where);
      if (menu?.where) {
        const { m, where } = menu;
        const d = m.yes - where.cursor;
        await sendKeys(paneId, [...Array(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter']).catch(() => {});
        return;
      }
    }
    if (Date.now() < deadline) setTimeout(() => void tick(), 1000).unref();
  };
  setTimeout(() => void tick(), 1000).unref();
}

/**
 * Codex's other startup question: hooks that are new or changed ("1. Review hooks  2. Trust all and continue  3. Continue
 * without trusting (hooks won't run)"). Shephrd only ever picks "Continue without trusting": trusting hooks lets them run
 * outside the sandbox, which is never Shephrd's call.
 */
export const HOOK_REVIEW = {
  question: /\bhooks? (?:is|are) new or changed\b/i,
  labels: ['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"],
  answer: 2,
};

const flat = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** A menu row with the cursor on it. `❭` is Devin's. */
const CURSOR_ROW = /^\s*(❯|›|❭|>|→)\s/;

/**
 * The keys that move a numbered menu's cursor to option `want` (0-based) and pick it, when the screen's last rows list
 * `labels` as `1. …`, `2. …` in that order: on one row each or side by side on one row (Codex draws both). The cursor is
 * the option a `›`/`❯`/`❭`/`>` marks, else the first. Null when the menu isn't there.
 */
export function menuKeys(screen: string, labels: string[], want: number): string[] | null {
  const tail = screen.replace(/\s+$/, '').split('\n').slice(-30).join('\n');
  const text = flat(tail);
  let at = 0;
  for (const [i, label] of labels.entries()) {
    const found = text.indexOf(flat(`${i + 1}. ${label}`), at);
    if (found < 0) return null;
    at = found;
  }
  const marks = [...tail.matchAll(/(?:❯|›|❭|>)\s*(\d+)[.)]/g)].map((m) => Number(m[1]) - 1).filter((n) => n >= 0 && n < labels.length);
  const cursor = marks.at(-1) ?? 0;
  const d = want - cursor;
  return [...Array(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter'];
}

/** What a startup screen asks and the keys that answer it: trust the folder (`TRUST_MENUS`), or leave hooks untrusted. */
export interface StartupAnswer {
  prompt: 'trust' | 'hooks';
  keys: string[];
}

/**
 * The answer to the startup question on `screen`, if it shows one: a folder-trust menu → its "trust" option; Codex's
 * hook review → "Continue without trusting". It does not look for the folder on screen (Codex's "Folder access" screen
 * never prints it), so a caller answers only for a pane it started itself in a folder it checked: see
 * `answerStartupPrompts`.
 */
export function startupAnswer(screen: string): StartupAnswer | null {
  const tail = screen.replace(/\s+$/, '').split('\n').slice(-30).join('\n');
  if (HOOK_REVIEW.question.test(tail)) {
    const keys = menuKeys(tail, HOOK_REVIEW.labels, HOOK_REVIEW.answer);
    if (keys) return { prompt: 'hooks', keys };
  }
  if (TRUST_QUESTION.test(tail)) {
    for (const m of TRUST_MENUS) {
      const keys = menuKeys(tail, m.labels, m.yes);
      if (keys) return { prompt: 'trust', keys };
    }
    // Claude Code 2.1's menu isn't numbered ("❯ No, exit" / "  Yes, I trust this folder", the cursor on "No"), which
    // `menuKeys` never matches: find the options by label and walk the cursor to "Yes" (as `acceptOwnWorktreeTrust` does).
    for (const m of TRUST_MENUS) {
      const where = locateOptions(tail, m.labels);
      if (!where || !CURSOR_ROW.test(tail.split('\n')[where.lines[where.cursor]!] ?? '')) continue;
      const d = m.yes - where.cursor;
      return { prompt: 'trust', keys: [...Array<string>(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter'] };
    }
  }
  return null;
}

/**
 * Answer a new pane's startup questions (`startupAnswer`) while `allowed()` still holds, for `ms`: the folder-trust
 * screen and then Codex's hook review, each once. For panes whose folder can't be read off the screen, so `allowed` must
 * check the pane itself (ideas: the pane's stamp and cwd, `ideas/agent.ts`). Never widens `acceptOwnWorktreeTrust`.
 */
export function answerStartupPrompts(paneId: string, allowed: () => Promise<boolean>, ms = 180_000, read: (paneId: string) => Promise<string> = (p) => readPane(p, 40), send: (paneId: string, keys: string[]) => Promise<unknown> = sendKeys): Promise<StartupAnswer['prompt'][]> {
  const deadline = Date.now() + ms;
  const answered: StartupAnswer['prompt'][] = [];
  return new Promise((resolve) => {
    const tick = async () => {
      const screen = await read(paneId).catch(() => null);
      if (screen === null) return resolve(answered);
      const a = startupAnswer(screen);
      if (a && !answered.includes(a.prompt) && (await allowed().catch(() => false))) {
        await send(paneId, a.keys).catch(() => {});
        answered.push(a.prompt);
      }
      if (answered.length === 2 || Date.now() >= deadline) return resolve(answered);
      setTimeout(() => void tick(), 1000);
    };
    setTimeout(() => void tick(), 1000);
  });
}

export interface Spawned {
  orchestratorId: string;
  /** Its name in 2–4 words (`store/session-records.ts`). */
  shortName: string;
  paneId: string;
  herdrWorkspaceId: string;
  /** Null when the repo has no commits and the Session runs in the primary checkout. */
  branch: string | null;
  path: string;
  requestId: string;
  kind: WorkKind;
  /** What it ends in (stamped `shephrd_outcome`, stored on the request). */
  outcome: SessionOutcome;
  /** False when the repo has no commits yet: the Session shares the primary checkout and won't commit. */
  worktree: boolean;
  /** `cloud`: the Session runs in its own sandbox box (`box`), not on this Mac. */
  runner: SessionRunner;
  box?: string;
  /** A cost note from the cloud caps (spend near the daily cap). */
  warning?: string | null;
  /** The intake triage of its request (direct or planned, why, by whom). */
  triage?: TriageDecision | null;
  /** A `pr` Session of a planned request without an approved plan starts with a plan for approval; its `outcome` stays as declared. */
  planFirst?: boolean;
}

/**
 * Where an orchestrator's Session runs (`cloud/default-runner.ts`): the runner it asked for, else a box when Settings →
 * Instabox is on and this repo can run in one, else here, with the reason.
 */
export async function resolveRunner(ws: Workspace, opts: { runner?: SessionRunner; runnerReason?: string; localReason?: string; harness?: TabAgentKind }): Promise<RunnerChoice> {
  const { enabled } = readInstaboxPrefs();
  const { runnerReason: reason, ...rest } = opts;
  const pin = readRunnerPin(ws.root);
  // The repo facts matter only when a box is a candidate: nothing asked for, and Instabox on or the Workspace pinned to it.
  const settled = opts.runner === 'cloud' || (opts.runner === 'local' && isLocalReason(opts.localReason));
  if (settled || (!enabled && pin !== 'cloud') || pin === 'local') return chooseRunner({ ...rest, reason, pin, enabled, repo: null, committed: false });
  const root = ws.root ?? '';
  const [repo, committed] = await Promise.all([originRepo(root), root ? hasCommits(root) : false]);
  return chooseRunner({ ...rest, reason, pin, enabled, repo, committed });
}

/** Where a Session's worktree goes: `<dataDir>/worktrees/<repo>/<branch>`, outside the repo so it stays clean. */
export const worktreeDir = (repo: string, branch: string) => path.join(config.dataDir, 'worktrees', slugify(repo), branch.replace(/\//g, '-'));

/**
 * The repo's folder name, from git: the main checkout is the parent of the common git dir, the same from the primary
 * checkout and from every linked worktree. Never the Workspace's name, which followed herdr's label (a tab's folder):
 * worktrees landed under `worktrees/fix-fix-mac-app-ui-lag-a523/` once the primary checkout's tab closed.
 */
export async function repoFolder(root: string, fallback: string): Promise<string> {
  try {
    const { stdout } = await run('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10_000 });
    const name = path.basename(path.dirname(stdout.trim()));
    if (name) return name;
  } catch {
    // Not a git checkout: the caller only makes worktrees for repos with commits, so this is a fallback.
  }
  return fallback;
}

/** `needsMac`: the caller's own call on whether it builds Swift (`macVerdict`); unset, judged from its title, request and prompt. */
type SpawnOpts = { title: string; shortName?: string; prompt: string; request: string; kind: WorkKind; outcome?: SessionOutcome; enrich?: boolean; requestId?: string; harness?: TabAgentKind; runner?: SessionRunner; runnerReason?: string; runnerBy?: RunnerChosenBy; runnerCode?: RunnerCode; localReason?: string; needsMac?: boolean };

/** What a spawn calls out to; tests pass their own. */
export interface SpawnDeps {
  enrich: typeof enrichPrompt;
  triage?: Parameters<typeof intakeGate>[2];
  cloud: typeof spawnCloud;
  log: (line: string) => void;
}
const realDeps: SpawnDeps = { enrich: enrichPrompt, cloud: spawnCloud, log: (l) => console.log(l) };

/** What one spawn carries along: its clock, its calls, and the enrichment already running beside it. */
interface SpawnRun {
  timer: SpawnTimer;
  deps: SpawnDeps;
  /** The enrichment addendum, or null. Never rejects. */
  addendum: Promise<string | null>;
  /** Aborted when the spawn failed: the enrichment pass stops and nothing more is saved. */
  failed: AbortSignal;
}

/**
 * Start the read-only enrichment pass (`enrich.ts`) unless `enrich: false` or it is off in settings. It runs from the first
 * moment of the spawn beside triage, fetch, worktree, tab and box, so it sees the prompt and outcome as the Workspace agent
 * gave them (before a planner-first note). Never rejects: on any trouble it is null and the Session gets the prompt alone.
 */
function startEnrichment(ws: Workspace, opts: SpawnOpts, run: Omit<SpawnRun, 'addendum'>): Promise<string | null> {
  if (opts.enrich === false || !ws.root) return Promise.resolve(null);
  const cwd = ws.root;
  return run.timer
    .stage('enrich', async () => run.deps.enrich({ prompt: opts.prompt, kind: opts.kind, outcome: opts.outcome ?? 'pr', workspaceName: ws.name, cwd, recent: listRequests(ws.id, 10).filter((r) => r.id !== opts.requestId) }, { signal: run.failed }))
    .catch(() => null);
}

/**
 * The prompt and what is known around it, once both are there: the Workspace agent's prompt verbatim, then the enrichment
 * addendum (saved on the ledger request), then related earlier work from long-term memory (memory/inject.ts; never the
 * request itself, '' when nothing clears the bar). Never rejects.
 */
async function promptWithContext(ws: Workspace, opts: SpawnOpts, req: RequestRecord, run: SpawnRun): Promise<string> {
  const [addendum, memory] = await Promise.all([run.addendum, run.timer.stage('memory', () => sessionMemoryBlock(`${opts.request}\n${opts.prompt}`, ws.id, [req.id])).catch(() => '')]);
  if (addendum && !run.failed.aborted) {
    req.enrichment = addendum;
    try {
      saveRequest(req);
    } catch (err) {
      console.error('[enrich] saving the addendum on the request:', (err as Error).message);
    }
  }
  return `${withEnrichment(opts.prompt, addendum)}${memory}`;
}

/**
 * Every Session starts here: the intake gate (intake.ts) triages the request and records it on the ledger, a `planned`
 * request with no approved plan gets a plan-first step (`planFirst`, brief led by `PLAN_FIRST_NOTE`; outcome unchanged), then the
 * Session itself starts (`startSession`). Enrichment starts first and runs beside all of it; only the brief waits for it.
 * Logs one `[spawn]` line with every stage's time (spawn-timing.ts).
 */
export async function spawnSession(ws: Workspace, opts: SpawnOpts, deps: Partial<SpawnDeps> = {}): Promise<Spawned> {
  const failure = new AbortController();
  const base = { timer: new SpawnTimer(), deps: { ...realDeps, ...deps }, failed: failure.signal };
  const run: SpawnRun = { ...base, addendum: startEnrichment(ws, opts, base) };
  let ref = opts.requestId;
  let ok = false;
  let why: unknown;
  try {
    const gate = await run.timer.stage('intake', () => intakeGate(ws.id, opts, run.deps.triage));
    ref = gate.req.id;
    try {
      const out = await startSession(ws, { ...opts, outcome: gate.outcome, requestId: gate.req.id, prompt: gate.planFirst ? `${PLAN_FIRST_NOTE}${opts.prompt}` : opts.prompt }, run);
      ok = true;
      markDispatched(gate);
      return { ...out, triage: gate.triage, planFirst: gate.planFirst };
    } catch (err) {
      if (gate.created) {
        gate.req.status = 'cancelled';
        saveRequest(gate.req);
      }
      throw err;
    }
  } catch (err) {
    why = err;
    failure.abort();
    throw err;
  } finally {
    run.deps.log(run.timer.line(opts.runner === 'cloud' ? 'cloud' : 'local', ok, ref, why));
  }
}

async function startSession(ws: Workspace, opts: SpawnOpts, spawn: SpawnRun): Promise<Spawned> {
  if (!ws.root) throw new Error(`${ws.name} has no folder`);
  const outcome = opts.outcome ?? 'pr';
  if (opts.runner === 'cloud') return spawnCloudSession(ws, opts, spawn);
  const root = ws.root;
  const existing = opts.requestId ? getRequest(opts.requestId) : null;
  // The ledger entry is written only once the Session is up; until then the branch carries a random suffix.
  const tag = existing?.id.slice(-4) ?? randomUUID().slice(0, 4);
  const committed = await hasCommits(root);
  const branch = committed ? `${opts.kind === 'bug' ? 'fix' : 'feat'}/${slugify(opts.title)}-${tag}` : null;
  let cwd = root;
  if (branch) {
    cwd = worktreeDir(await repoFolder(root, ws.name), branch);
    await mkdir(path.dirname(cwd), { recursive: true });
    const base = await spawn.timer.stage('fetch', () => baseRef(root));
    await spawn.timer.stage('worktree', () => run('git', ['-C', root, 'worktree', 'add', '-b', branch, cwd, base], { timeout: 60_000 }));
  }
  const kind = opts.harness ?? readHarnessSettings().orchestrator;
  let req: RequestRecord | null = null;
  let tab: { tabId: string; paneId: string } | null = null;
  // Codex, OpenCode and Devin have no SessionStart hook telling them they are a Shephrd Project agent: the brief does.
  // Composed before launch so it can ride the harness's own prompt mechanism (`firstMessageArgs`) — a file for Devin,
  // a one-line pointer for Claude Code and Codex — instead of being typed into a TUI that may still be loading.
  let first = '';
  let launch: string[] | null = null;
  try {
    req = existing ?? newRequest(ws.id, opts.request, opts.prompt);
    tab = await spawn.timer.stage('tab', () => createTab(ws.id, cwd, opts.title.slice(0, 48)));
    await stampPane(tab.paneId, { [PARENT_TOKEN]: ws.id, [REQUEST_TOKEN]: req.id, [KIND_TOKEN]: opts.kind, [OUTCOME_TOKEN]: outcome, [SHORT_NAME_TOKEN]: resolveShortName(opts.title, opts.shortName), ...(branch ? { [BRANCH_TOKEN]: branch } : {}), ...(opts.runnerReason ? { [RUNNER_REASON_TOKEN]: opts.runnerReason.slice(0, 300) } : {}), ...(opts.runnerBy ? { [RUNNER_BY_TOKEN]: opts.runnerBy } : {}), ...(opts.runnerCode ? { [RUNNER_CODE_TOKEN]: opts.runnerCode } : {}) });
    // The worktree and the tab are up: only now wait for the enrichment that has been running since the spawn began.
    const prompt = await promptWithContext(ws, opts, req, spawn);
    first = `${rolePreamble(kind, ws.name)}${briefFor(opts.kind, outcome)}\n\n${prompt}${branch ? outcomeFooter(outcome) : `${NO_COMMITS_FOOTER}${deliverNote(outcome)}`}`;
    try {
      launch = firstMessageArgs(kind, writePromptFile(req.id, first));
    } catch {
      launch = null; // no prompt file: the brief is typed once the agent can take it
    }
    // Pre-trust the folder (Claude Code, Codex) and launch in the harness's non-interactive permission mode, so the
    // folder-trust and allow/deny prompts never appear; the liveness check below relays whatever still slips through.
    trustWorktreeFolder(kind, cwd);
    await refuseWorkspaceRoot(cwd, root, branch);
    const paneId = tab.paneId;
    await spawn.timer.stage('launch', async () => startWhenShellReady(paneId, kind, freeAgentName(kind, await getSnapshot()), [...launchArgs(kind, ws.id, { cwd, paneId }), ...unattendedArgs(kind), ...(launch ?? [])]));
  } catch (err) {
    // Leave nothing half-made behind: the tab and the new (empty) worktree and branch go, and a new request is cancelled.
    if (tab) await closeTab(tab.tabId).catch(() => {});
    if (branch) {
      await run('git', ['-C', root, 'worktree', 'remove', '--force', cwd]).catch(() => {});
      await run('git', ['-C', root, 'branch', '-D', branch]).catch(() => {});
    }
    if (!existing && req) {
      req.status = 'cancelled';
      saveRequest(req);
    }
    throw err;
  }
  if (branch) acceptOwnWorktreeTrust(tab.paneId, cwd);
  // Harnesses without a launch-time prompt (OpenCode — a pointer file would trip its external-directory permission —
  // or the prompt file couldn't be written) get the brief typed once the agent can take it, as before.
  if (!launch) deliverWhenReady(tab.paneId, first);
  // Arm the five-minute liveness check and the mid-run prompt scan: nothing is answered automatically, a stall is
  // relayed to the Workspace agent.
  armSession({ paneId: tab.paneId, workspaceId: ws.id, orchestratorId: tab.tabId, harness: kind, branch });
  req.prompt ??= opts.prompt;
  req.kind = opts.kind;
  req.outcome = outcome;
  req.status = 'in-progress';
  req.sessions.push({ orchestratorId: tab.tabId, paneId: tab.paneId, label: opts.title });
  recordSpawn(tab.tabId, ws.id);
  saveRequest(req);
  recordOpened({ id: tab.tabId, workspaceId: ws.id, title: opts.title, shortName: opts.shortName, branch, requestId: req.id });
  remember({
    kind: 'note',
    ref: req.id,
    workspaceId: ws.id,
    text: `${opts.kind === 'bug' ? 'Bug' : 'Feature'} Session "${opts.title}" (outcome ${outcome}; ${branch ?? 'primary checkout, no commits yet'}, ${tab.tabId}) started for request ${req.id}: ${opts.request}`,
  });
  return { orchestratorId: tab.tabId, shortName: resolveShortName(opts.title, opts.shortName), paneId: tab.paneId, herdrWorkspaceId: ws.id, branch, path: cwd, requestId: req.id, kind: opts.kind, outcome, worktree: !!branch, runner: 'local', warning: setupWarning(kind) };
}

/**
 * A cloud Session (`server/src/cloud/`): the same branch name, ledger request and stamps as a local one, but the checkout
 * and Claude Code live in a sandbox box and the tab mirrors it over SSH. Needs a GitHub `origin` (the box clones it) and
 * Claude Code (no other harness runs in the box yet). Caps refuse with a 429 `CloudError`; nothing is left behind.
 */
async function spawnCloudSession(ws: Workspace, opts: SpawnOpts, spawn: SpawnRun): Promise<Spawned> {
  const root = ws.root!;
  const outcome = opts.outcome ?? 'pr';
  if (opts.harness && opts.harness !== 'claude') throw new Error('A cloud Session runs Claude Code only; drop `harness` or use runner: local.');
  const repo = await originRepo(root);
  if (!repo) throw new Error(`${ws.name} has no GitHub origin remote, so a cloud box has nothing to clone. Use runner: local.`);
  if (!(await hasCommits(root))) throw new Error(`${ws.name} has no commits yet, so there is no branch to push from a box. Use runner: local.`);
  // The box fetches for itself; this fetch only keeps the checkout's refs fresh for the enrichment pass, so it holds nothing
  // up, unless the base branch isn't known here yet (some gits learn `origin/HEAD` from a fetch).
  const fetched = spawn.timer.stage('fetch', () => run('git', ['-C', root, 'fetch', '--quiet', 'origin'], { timeout: 30_000 })).catch(() => null);
  if (!(await run('git', ['-C', root, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { timeout: 5000 }).catch(() => null))) await fetched;
  const base = await originDefault(root);
  const existing = opts.requestId ? getRequest(opts.requestId) : null;
  const req = existing ?? newRequest(ws.id, opts.request, opts.prompt);
  const branch = `${opts.kind === 'bug' ? 'fix' : 'feat'}/${slugify(opts.title)}-${req.id.slice(-4).toLowerCase().replace(/[^a-z0-9]/g, '0')}`;
  let out: Awaited<ReturnType<typeof spawnCloud>>;
  // Not awaited: the box is made and prepared while the brief is being written. It never rejects.
  const brief = promptWithContext(ws, opts, req, spawn).then((prompt) => `${briefFor(opts.kind, outcome)}\n\n${prompt}${CLOUD_FOOTER}${deliverNote(outcome)}${outcome === 'plan' || outcome === 'answer' ? CLOUD_DOC_NOTE : ''}`);
  // Swift work by the title and the user's own words, never the composed brief; a plan or answer Session never needs NoMac.
  const mac = macVerdict(opts.needsMac, opts.title, `${opts.request}\n${opts.prompt}`, outcome);
  try {
    out = await spawn.deps.cloud({ ws, title: opts.title, shortName: resolveShortName(opts.title, opts.shortName), kind: opts.kind, outcome, branch, base, repo, requestId: req.id, needsMac: mac.apple, macEvidence: mac.evidence, macText: `${opts.request}\n${opts.prompt}`, runnerReason: opts.runnerReason, runnerBy: opts.runnerBy, runnerCode: opts.runnerCode, brief, timer: spawn.timer });
  } catch (err) {
    if (!existing) {
      req.status = 'cancelled';
      saveRequest(req);
    }
    throw err;
  }
  req.prompt ??= opts.prompt;
  req.kind = opts.kind;
  req.outcome = outcome;
  req.status = 'in-progress';
  req.sessions.push({ orchestratorId: out.tabId, paneId: out.paneId, label: opts.title });
  recordSpawn(out.tabId, ws.id);
  saveRequest(req);
  recordOpened({ id: out.tabId, workspaceId: ws.id, title: opts.title, shortName: opts.shortName, branch, requestId: req.id });
  remember({
    kind: 'note',
    ref: req.id,
    workspaceId: ws.id,
    text: `${opts.kind === 'bug' ? 'Bug' : 'Feature'} cloud Session "${opts.title}" (${branch}, box ${out.box}, ${out.tabId}) started for request ${req.id}: ${opts.request}`,
  });
  armSession({ paneId: out.paneId, workspaceId: ws.id, orchestratorId: out.tabId, harness: 'claude', branch });
  return { orchestratorId: out.tabId, shortName: resolveShortName(opts.title, opts.shortName), paneId: out.paneId, herdrWorkspaceId: ws.id, branch, path: '', requestId: req.id, kind: opts.kind, outcome, worktree: false, runner: 'cloud', box: out.box, warning: out.warning };
}

/** In a cloud box `publish_artifact` works with a `path`: the page (and its assets) is uploaded to Shephrd. Inline `content` is capped. */
const CLOUD_DOC_NOTE = '\nIn a cloud box `publish_artifact` works: pass `path` to an HTML or Markdown file, or a folder with index.html and its assets (a plan-lens page), and it is uploaded to Shephrd; then deliver with its `artifactId`. Do not inline a long page as `content`: from a box an inline string is capped at about 32 KB.';

type SendRequest = { text: string; requestId?: string } | null;

/** Route a refined prompt to an existing Session (or any Project of the Workspace) and log it on the request. Waits for the delivery. */
export async function sendToSession(o: Orchestrator, prompt: string, request: SendRequest): Promise<string | null> {
  await deliverTo(o, prompt);
  if (!request) return null;
  const req = requestOf(o, prompt, request).req;
  linkSend(req, o);
  return req.id;
}

async function deliverTo(o: Orchestrator, prompt: string): Promise<PromptDelivery> {
  const delivery = await promptPane(o.leadPaneId, systemTurn('from the Workspace agent', prompt), { launchWaitMs: TOOL_LAUNCH_WAIT_MS });
  markActed(o.id, Date.now(), false);
  cloudActed(o.leadPaneId);
  return delivery;
}

function requestOf(o: Orchestrator, prompt: string, request: NonNullable<SendRequest>): { req: RequestRecord; created: boolean } {
  const known = request.requestId ? getRequest(request.requestId) : null;
  return known ? { req: known, created: false } : { req: newRequest(o.workspaceId, request.text, prompt), created: true };
}

function linkSend(req: RequestRecord, o: Orchestrator) {
  // Cancelled before any Session had it: the message that opened it wasn't delivered, and here it is again.
  if (req.status === 'open' || (req.status === 'cancelled' && !req.sessions.length)) req.status = 'in-progress';
  if (!req.sessions.some((s) => s.orchestratorId === o.id)) req.sessions.push({ orchestratorId: o.id, paneId: o.leadPaneId, label: o.name });
  saveRequest(req);
}

export type QueuedSend = { ok: true; id: string; requestId: string | null; ahead: number; duplicate?: true } | { ok: false; reason: string };

/**
 * `sendToSession` that answers before the message is delivered (`session-sends.ts`: in order per Session, failures
 * reported). Refused now: an empty message, a Session being closed, one whose agent is blocked on a prompt. The ledger
 * request exists, and its id is returned, at once; the Session is linked to it when the message is there, and a request
 * made for a message that surely never arrived is cancelled.
 */
export async function sendInBackground(
  o: Orchestrator,
  prompt: string,
  request: SendRequest,
  /** `current`: the Session as it is when its turn comes (its lead's pane can change). */
  deps: { report: (message: string) => void; current?: () => Orchestrator | undefined; deliver?: typeof deliverTo; limitMs?: number },
): Promise<QueuedSend> {
  if (!prompt.trim()) return { ok: false, reason: 'The message is empty; nothing was sent.' };
  // The fleet state can be a moment behind: herdr is asked before a message is refused over it (it refuses a blocked agent too).
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
  if (lead?.status === 'blocked' && (await getPane(o.leadPaneId).catch(() => null))?.agent_status === 'blocked') {
    return { ok: false, reason: `"${o.name}" is blocked, waiting on a prompt of its own; that has to be answered first. Nothing was sent.` };
  }
  if (isClosing(o.id)) return { ok: false, reason: `"${o.name}" is being closed. Nothing was sent.` };
  // No await from here on: a second call with the same text sees the first.
  const waiting = pendingSend(o.id, prompt);
  if (waiting) return { ok: true, ...waiting, ahead: 0, duplicate: true };
  const ledger = request ? requestOf(o, prompt, request) : null;
  const requestId = ledger?.req.id ?? null;
  const deliver = deps.deliver ?? deliverTo;
  const { id, ahead } = queueSend({
    workspaceId: o.workspaceId,
    sessionId: o.id,
    sessionName: o.name,
    prompt,
    requestId,
    report: deps.report,
    limitMs: deps.limitMs,
    // Closed from the app meanwhile: wait for how that ends. A close that was refused leaves the Session, and the message goes.
    before: async () => {
      await closingRuns.get(o.id);
      if (isClosing(o.id)) throw new HerdrError('session_closed', 'the Session was closed first');
    },
    deliver: async () => deliver(deps.current?.() ?? o, prompt),
    settled: (arrived) => {
      // Read again: it may have changed while the message waited.
      const req = requestId ? getRequest(requestId) : null;
      if (!req) return;
      if (arrived) linkSend(req, deps.current?.() ?? o);
      else if (ledger!.created && req.status === 'open' && !req.sessions.length) {
        req.status = 'cancelled';
        saveRequest(req);
      }
    },
  });
  return { ok: true, id, requestId, ahead };
}

export type CloseOutcome =
  | { closed: true; closedId: string; removedWorktree: boolean; kept: string[] }
  | { closed: false; reason: string };

/**
 * Why a worktree can't be removed without losing something: uncommitted files, or commits not on its upstream. With no
 * upstream, the commits on no remote and no other branch count (a fresh branch with nothing of its own is safe). Empty
 * means it is safe to remove — everything is on the remote.
 */
export async function unsaved(checkout: string): Promise<string[]> {
  return describeUnsaved(await unsavedFacts(checkout));
}

/** `unsaved` as numbers, for the close button's facts (`tabs/close-preview.ts`). */
export async function unsavedFacts(checkout: string): Promise<UnsavedFacts> {
  const git = (...args: string[]) => run('git', ['-C', checkout, ...args], { timeout: 15_000 }).then((r) => r.stdout.trim(), () => null);
  const [status, ahead] = await Promise.all([git('status', '--porcelain'), git('rev-list', '--count', '@{u}..HEAD')]);
  if (status === null) return { readable: false, uncommitted: 0, unpushed: 0, noUpstream: false };
  const uncommitted = status ? status.split('\n').length : 0;
  if (ahead !== null) return { readable: true, uncommitted, unpushed: Number(ahead) || 0, noUpstream: false };
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
  // `--exclude` before `--branches` takes the short branch name (not `refs/heads/…`).
  const own = await git('rev-list', '--count', 'HEAD', '--not', ...(branch && branch !== 'HEAD' ? [`--exclude=${branch}`] : []), '--branches', '--remotes');
  // Unreadable count: assume something is unpushed rather than call it safe.
  return { readable: true, uncommitted, unpushed: own === null ? 1 : Number(own) || 0, noUpstream: true };
}

/**
 * Where a Project or Session lives, as closing sees it: its lead, its checkout, and whether that is its own worktree.
 * git says whether it is a worktree, not the pane's branch stamp: a stamp that got lost closed Sessions as plain tabs,
 * with no unsaved-work check and their worktree left behind. Its own means Shephrd made it (or stamped the tab), so
 * closing a tab that merely sits in some other worktree never removes it. `shared`: another tab is in it too.
 */
export async function closeTarget(fleet: Fleet, o: Orchestrator) {
  const lead = o.agents.find((a) => a.paneId === o.leadPaneId) ?? o.agents[0];
  const root = fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null;
  const dir = o.session?.path || lead?.cwd || root || '';
  const linked = o.session?.cloud ? null : await linkedWorktree(dir);
  const isWorktree = !!linked && (isSessionWorktree(linked.top) || !!o.session?.branch);
  // An unreadable folder a Session was stamped with still counts as its worktree: nothing says it is safe to drop.
  const unreadable = !linked && !!(o.session?.branch && o.session.path && root && !o.session.cloud && real(o.session.path) !== real(root) && (await run('git', ['-C', dir, 'rev-parse', 'HEAD'], { timeout: 5_000 }).then(() => false, () => true)));
  const cwd = isWorktree ? linked!.top : dir;
  const shared = isWorktree && (fleet.snapshot?.panes ?? []).some((p) => p.tab_id !== o.id && isUnder(real(p.cwd), real(cwd)));
  return { lead, root, cwd, isWorktree: isWorktree || unreadable, main: linked?.main ?? root, branch: linked?.branch ?? o.session?.branch ?? null, shared };
}

/**
 * Close a Project or Session. Never asks, and closing is reversible:
 *
 * - It is recorded first (`recordClosed`): name, folder, branch, the agent's own session id, request, PRs — so
 *   `reopenSession` can start the same conversation again in a new tab.
 * - A Session's worktree is removed only when everything in it is on the remote; otherwise it stays on disk
 *   (`kept` says why) and reopening picks it up as it was. The primary checkout is never touched.
 * - Now: work is never parked. With uncommitted or unpushed work it refuses (the Workspace agent gets it committed
 *   and PR'd first) unless `discard`, which force-removes the worktree; committed work stays on its local branch.
 * - Its agents' scratch folders in the temp dir go once they have ended, in the background (scratch/live.ts). A reopened
 *   Session starts with an empty one.
 * - It refuses only while the agent is mid-turn (closing would cut it off), unless `stop`: you chose to stop it from the
 *   app's close button (`closeFromApp`).
 *
 * Before closing became reversible: "Close a Session (or Project) tab once its request is done. The Close check runs
 * first; any `warn` finding (uncommitted or unpushed work, an open PR, a working agent) stops it unless `force`. A
 * Session's worktree is removed too (git refuses a dirty one unless forced); a plain Project tab is just closed."
 */
export async function closeSession(fleet: Fleet, o: Orchestrator, opts: CloseOpts): Promise<CloseOutcome> {
  return closeOnce(o, async (finish) => {
    const step = await prepareClose(fleet, o, opts, false);
    if (!step.closed) return step;
    const removedWorktree = await step.teardown();
    finish(true);
    return { closed: true, closedId: step.closedId, removedWorktree, kept: step.kept };
  });
}

export type BackgroundClose = { closed: true; closedId: string; teardown: 'background'; kept: string[] } | { closed: false; reason: string };

/**
 * `closeSession` that answers once the decision is made and the closed record exists. Every refusal is still an answer:
 * working, unsaved or unpushed work (a cloud box is looked into), an upload in flight, messages not delivered yet. What
 * goes on behind the answer is the teardown, and nothing in it trusts that first look:
 *
 * - a cloud box goes through the whole `closeCloud` again, so it is looked at right before it is deleted. If it is refused
 *   then, or can't be deleted, the tab stays open, the closed record is taken back and the Workspace agent is told;
 * - a worktree is checked again after it is out of the way (`removeOwnWorktree`) and put back if anything is unsaved.
 *
 * Until it ends the tab counts as closing: no second close, no message to it, and a reopen waits for it (`closeSettled`).
 */
export async function closeInBackground(fleet: Fleet, o: Orchestrator, opts: CloseOpts, report: (message: string) => void): Promise<BackgroundClose> {
  return closeOnce(o, async (finish) => {
    const step = await prepareClose(fleet, o, opts, true);
    if (!step.closed) return step;
    const { closedId, kept } = step;
    const answered = [...kept];
    const work = openWork({ workspaceId: o.workspaceId, kind: 'close', key: `close:${o.id}`, what: `"${o.name}" [${o.id}]`, ref: closedId, report });
    const settled = (closingRuns.get(o.id) ?? Promise.resolve()).finally(() => tearingDown.delete(closedId));
    tearingDown.set(closedId, settled);
    void step
      .teardown()
      .then(
        () => {
          finish(true);
          const stayed = kept.filter((k) => !answered.includes(k));
          work.end(stayed.length ? `"${o.name}" [${o.id}] is closed (${closedId}), but its worktree stays on disk: ${stayed.join(', ')}.` : null);
        },
        (err: Error) => {
          if (err instanceof BoxStays) {
            finish(false);
            try {
              unrecordClosed(closedId);
            } catch (e) {
              console.error(`[sessions] take back ${closedId}:`, (e as Error).message);
            }
            work.end(`"${o.name}" [${o.id}] was not closed after all, and its tab and box are still there (${closedId} is gone): ${err.message}`);
            return;
          }
          finish(false);
          work.end(`Closing "${o.name}" [${o.id}] (${closedId}) did not finish: ${err.message}. If list_sessions still shows it, close_session it again.`);
        },
      )
      .finally(() => fleet.refreshNow?.());
    return { closed: true, closedId, teardown: 'background', kept: answered };
  });
}

type CloseOpts = { reason: string; auto?: boolean; prs?: ClosedSession['prs']; discard?: boolean; stop?: boolean };

/** The box was refused, or could not be deleted, when the teardown came to it: nothing of the Session is gone. */
class BoxStays extends Error {}

/** Tabs `closeSession` is closing or just closed, by when; a stale herdr snapshot may list one a moment longer. */
const closing = new Map<string, number>();
const CLOSE_SETTLE_MS = 60_000;
/** Settles when the close of this tab has ended, teardown included, whichever way. */
const closingRuns = new Map<string, Promise<void>>();
/** The same, by closed record, while a teardown runs in the background. */
const tearingDown = new Map<string, Promise<void>>();

const isClosing = (id: string) => Date.now() - (closing.get(id) ?? 0) < CLOSE_SETTLE_MS;

/** Wait until the close recorded as `closedId` is over (it may have been taken back). At once when nothing runs. */
export const closeSettled = async (closedId: string): Promise<void> => tearingDown.get(closedId);

/**
 * One close per tab: a second caller (the auto-close sweep and the Workspace agent, or two sweeps) while it runs, or
 * moments after, gets a refusal instead of writing a second record and report. `run` calls `finish` when the close is
 * over; a refusal or an error ends it here.
 */
async function closeOnce<T extends { closed: boolean }>(o: Orchestrator, run: (finish: (closed: boolean) => void) => Promise<T>): Promise<T | { closed: false; reason: string }> {
  if (isClosing(o.id)) return { closed: false, reason: `"${o.name}" is already being closed.` };
  closing.set(o.id, Infinity);
  let settle!: () => void;
  closingRuns.set(o.id, new Promise<void>((r) => (settle = r)));
  const finish = (closed: boolean) => {
    if (closed) closing.set(o.id, Date.now());
    else closing.delete(o.id);
    closingRuns.delete(o.id);
    settle();
  };
  try {
    const out = await run(finish);
    if (!out.closed) finish(false);
    return out;
  } catch (err) {
    finish(false);
    throw err;
  }
}

/**
 * Everything of a close before its teardown: the refusals, then the closed record. `later`: the teardown runs after the
 * caller has answered, so a cloud box is only looked at here and deleted there; otherwise the box goes here, before the record.
 */
async function prepareClose(
  fleet: Fleet,
  o: Orchestrator,
  opts: CloseOpts,
  later: boolean,
): Promise<{ closed: false; reason: string } | { closed: true; closedId: string; kept: string[]; teardown: () => Promise<boolean> }> {
  // Messages the Workspace agent sent that are not there yet would be lost. Only the user's own close goes ahead (they are reported).
  const unsent = opts.stop ? 0 : pendingSends(o.id);
  if (unsent) return { closed: false, reason: `"${o.name}" has ${unsent} message${unsent === 1 ? '' : 's'} from you still being delivered; closing would lose ${unsent === 1 ? 'it' : 'them'}. Try again in a moment.` };
  // A file the Session is handing to Shephrd (upload_artifact) must land first, `discard` or not.
  const uploading = inFlightFor({ orchestratorId: o.id, boxId: o.session?.cloud?.box });
  if (uploading.length) return { closed: false, reason: `"${o.name}": ${inFlightNote(uploading)}.` };
  // A close from the app or the agent passes no PRs (only auto-close does): keep the ones it raised, from its request,
  // its last plan and the PRs its harness opened, so the closed Session still links to them. Read beside the checks.
  const raised = opts.prs ? Promise.resolve(opts.prs) : closingPrs(fleet, o).catch(() => []);
  const { lead, cwd, isWorktree, main, branch, shared } = await closeTarget(fleet, o);
  // "Working" means a live agent mid-turn. A cloud Session's agent that is gone (its status is `dead`, or it still reads
  // `working` because nothing has asked its box yet) has no turn to cut off.
  const agentGone = !!o.session?.cloud && !!lead && (lead.status === 'dead' || (lead.status === 'working' && (await cloudAgentGone(o, lead.paneId))));
  if (lead?.status === 'working' && !agentGone && !opts.stop) return { closed: false, reason: `"${o.name}" is working right now; closing would cut it off.` };
  // A worktree another tab is in stays, so closing this tab loses nothing in it.
  const unsavedWork = isWorktree && !shared ? await unsaved(cwd) : [];
  // Work is never parked: unsaved work gets committed and PR'd first, or dropped on purpose (`discard`).
  if (unsavedWork.length && !opts.discard) {
    return { closed: false, reason: `"${o.name}" has ${unsavedWork.join(', ')}. Have it commit, push and open a PR, or close with discard: true to drop it.` };
  }
  // A cloud Session's work is in its box: check it there (unless discarding), then delete the box before the tab goes.
  if (o.session?.cloud) {
    const box = await closeCloud(o, { discard: !!opts.discard, check: later, agentGone });
    if (!box.closed) return { closed: false, reason: `"${o.name}": ${box.reason}` };
  }
  const kept: string[] = shared ? ['another tab is in it'] : [];
  const prs = await raised;
  // What the ledger links below (request-settle.ts): the record's PRs plus the ones whose head is its branch, so a
  // cloud Session's PR and one opened while the server was down are found too. Only a branch of its own: a plain tab in
  // the primary checkout is on `main`, and a fork's PR can have that head.
  const prUrls = await sessionPrUrls(fleet, o, isWorktree || o.session?.branch ? branch : null, [...prs, ...(opts.prs ?? [])]);
  const closedId = recordClosed({
    workspaceId: o.workspaceId,
    name: o.name,
    orchestratorId: o.id,
    agentKind: lead?.kind ?? 'claude',
    // herdr reports no session id for every harness (Devin's integration may be missing): the transcript reader's.
    agentSessionId: lead?.sessionId ?? (lead ? fleet.transcriptSessionOf(lead.paneId) : null),
    cwd,
    ...(o.session?.cloud ? { runner: 'cloud' as const } : {}),
    branch: isWorktree ? branch : (o.session?.branch ?? null),
    isWorktree,
    worktreeKept: isWorktree && kept.length > 0,
    kept,
    requestId: o.session?.requestId ?? null,
    kind: o.session?.kind ?? null,
    prs,
    reason: opts.reason,
    auto: !!opts.auto,
  });
  recordClosedAs({ id: o.id, workspaceId: o.workspaceId, title: o.name, shortName: o.session?.shortName, branch: o.session?.branch ?? branch ?? null, requestId: o.session?.requestId ?? null, closedId, closedAt: Date.now(), prs: (opts.prs ?? []).map((p) => ({ url: p.url, number: p.number, title: null })) });

  /** Whether its worktree was removed; why not goes on `kept`. */
  const teardown = async (): Promise<boolean> => {
    if (later && o.session?.cloud) {
      const box = await closeCloud(o, { discard: !!opts.discard, agentGone }).catch((err: Error) => ({ closed: false as const, reason: `its box could not be deleted: ${err.message}` }));
      if (!box.closed) throw new BoxStays(box.reason);
    }
    let removedWorktree = false;
    const ownWorkspace = o.session && !o.session.inTab ? o.session.herdrWorkspaceId : undefined;
    const freeScratch = closingScratch(fleet, { tab: o.id, workspace: ownWorkspace }, o.agents.map((a) => a.sessionId));
    if (o.session && !o.session.inTab) {
      // An older Session: its own herdr worktree workspace.
      await removeWorktree(o.session.herdrWorkspaceId, !!opts.discard);
      removedWorktree = true;
    } else {
      await closeTab(o.id);
      if (isWorktree && main && !shared) {
        const why = await removeOwnWorktree(cwd, main, !!opts.discard);
        removedWorktree = !why;
        if (why) {
          console.error(`[sessions] worktree remove ${cwd} failed:`, why);
          setWorktreeKept(closedId, [why]);
          kept.push(why);
        }
      }
    }
    freeScratch();
    // Every unfinished request this tab worked on, not only the one it was spawned for: a request sent to it later
    // (`send_to_session`) lists the tab too, and used to stay `in-progress` for good.
    const reqs = new Map<string, RequestRecord>();
    const stamped = o.session?.requestId ? getRequest(o.session.requestId) : null;
    if (stamped) reqs.set(stamped.id, stamped);
    for (const r of requestsOfTab(o.workspaceId, o.id)) if (!reqs.has(r.id) && !r.chat && (!r.outcome || r.outcome === 'pr')) reqs.set(r.id, r);
    const known = new Map([...prs, ...(opts.prs ?? [])].map((p) => [p.url, p.state]));
    for (const req of reqs.values()) {
      // Its PRs go on the ledger now: a closed Session's "Needs you" PR card comes from there alone.
      for (const url of prUrls) linkPr(req, url, null);
      const open = req.sessions.filter((s) => s.orchestratorId !== o.id && fleet.orchestrators().some((x) => x.id === s.orchestratorId));
      if (!open.length && req.status !== 'cancelled') {
        // A `pr` request with a PR that isn't known settled waits in `review`: `settleRequests` makes it done on merge.
        const waiting = !req.chat && (!req.outcome || req.outcome === 'pr') && req.prs.some((p) => known.get(p.url) !== 'merged' && known.get(p.url) !== 'closed');
        req.status = waiting ? 'review' : 'done';
        if (!waiting) finishPlan(req.id);
      }
      saveRequest(req);
      remember({ kind: 'note', ref: req.id, workspaceId: req.workspaceId, text: `Session "${o.name}" closed${opts.auto ? ' automatically' : ''} (${opts.reason}); request ${req.id} is ${req.status}.` });
    }
    return removedWorktree;
  };
  return { closed: true, closedId, kept, teardown };
}

/** The PRs a Session raised, as its closed record keeps them: request, last plan, opened by its lead or Workers; this repo only. */
async function closingPrs(fleet: Fleet, o: Orchestrator): Promise<ClosedSession['prs']> {
  const req = o.session?.requestId ? getRequest(o.session.requestId) : null;
  const opened: string[] = [];
  for (const paneId of [o.leadPaneId, ...o.spawned.map((w) => w.paneId)]) {
    const content = await fleet.content(paneId).catch(() => null);
    if (content?.mode === 'transcript') opened.push(...openedPrUrls(content.messages));
  }
  const scope = await workspaceRepos(fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null);
  return closedPrsOf(req?.prs ?? [], o.plan?.pullRequests ?? [], opened, cachedPr).filter((p) => prInScope(p.url, scope));
}

/**
 * The PRs a Session raised, as far as can be told when it closes: the ones its closed record keeps (`closingPrs`) and
 * the PRs whose head is its branch (`gh`, so it also covers a cloud Session and a PR opened while the server was down).
 * Only PRs in its Workspace's repo. Best effort: a failed read links nothing more.
 */
async function sessionPrUrls(fleet: Fleet, o: Orchestrator, branch: string | null, given: ClosedSession['prs'] | undefined): Promise<string[]> {
  const urls = new Set<string>((given ?? []).map((p) => p.url));
  const root = fleet.state?.workspaces?.find((w) => w.id === o.workspaceId)?.root ?? null;
  try {
    if (root && branch) for (const u of await branchPrs(root, branch)) urls.add(u);
    const scope = await workspaceRepos(root);
    return [...urls].filter((u) => prInScope(u, scope));
  } catch {
    return [];
  }
}

/**
 * Remove a closed Session's worktree; null when it is gone, else why it stays (the sweep, worktrees/sweep.ts, tries
 * again). Shephrd's own go through `retire` (all at once, the files deleted in the background). One somewhere else is
 * `git worktree remove`d with no time limit: a killed one leaves it half deleted.
 */
async function removeOwnWorktree(cwd: string, main: string, discard: boolean): Promise<string | null> {
  // Forced only when you chose to drop its work (`discard`); otherwise never forced: git refuses if something changed in between, and then the worktree simply stays.
  if (isSessionWorktree(cwd)) {
    const check = async (at: string) => (await unsaved(at)).join(', ') || null;
    return withWorktrees(() => retire(cwd, main, discard ? undefined : check)).catch((err: Error) => err.message);
  }
  return run('git', ['-C', main, 'worktree', 'remove', ...(discard ? ['--force'] : []), cwd]).then(
    () => null,
    (err: Error) => `git refused to remove it: ${err.message}`,
  );
}

/**
 * What a model reads about a Session: its state, plan, live activity and recent conversation. Also the change
 * fingerprint. Routines' `question` checks and the close button's summary both read this.
 */
export async function sessionContext(fleet: Fleet, activity: Activity, o: Orchestrator) {
  const transcript = await readAgentText(fleet, o.leadPaneId, 16, 6000);
  const todos = o.plan?.waves.flatMap((w) => w.todos) ?? [];
  const recent = activity.recent(o.id, 10, 6 * 3600_000).map((l) => `${new Date(l.at).toISOString().slice(11, 16)} ${l.who}: ${l.text}`);
  const facts = [
    `Agent "${o.name}" — status ${o.status}${o.needsYou ? ', blocked on the user' : ''}`,
    `Still running: ${stillRunning(o) ?? 'no'}`,
    o.plan ? `Plan "${o.plan.title}": ${o.plan.status}, ${todos.filter((t) => t.status === 'merged').length}/${todos.length} todos merged, PRs ${o.plan.pullRequests.map((p) => `#${p.number} ${p.state}`).join(', ') || 'none'}` : 'No plan reported',
    `Workers: ${o.spawned.map((w) => `${w.role} ${w.status}`).join(', ') || 'none'}`,
  ].join('\n');
  const fingerprint = `${o.status}|${o.lastActivityAt}|${todos.filter((t) => t.status === 'merged').length}|${o.spawned.map((w) => w.status).join(',')}|${recent.at(-1) ?? ''}`;
  return { text: `${facts}\n\nLive activity (newest last):\n${recent.join('\n') || 'none'}\n\nRecent conversation:\n${transcript}`, fingerprint };
}

/** Summaries by Session fingerprint: a model run that outlives the sheet's budget still lands here for the next open. */
const summaries = new Map<string, { at: number; text: Promise<string> }>();
const SUMMARY_TTL_MS = 10 * 60_000;

/**
 * The close button's preview (`GET /sessions/:id/close-preview`): facts from herdr, git and the plan via the same
 * `closeTarget` / `unsavedFacts` that `closeSession` decides with, and with `summary` an AI summary of what's left
 * (`tabs/close-preview.ts`). Only an active tab asks the model.
 */
export async function closePreview(fleet: Fleet, activity: Activity, o: Orchestrator, opts: { summary: boolean }): Promise<ClosePreview> {
  const { cwd, isWorktree, shared } = await closeTarget(fleet, o);
  const git = isWorktree && !shared ? await unsavedFacts(cwd) : null;
  const branch = o.session?.branch ?? (cwd ? await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 }).then((r) => r.stdout.trim() || null, () => null) : null);
  const base = previewFacts({ o, branch, git, running: stillRunning(o) });
  if (!base.active) return base;
  const summary = summaryFor(fleet, activity, o, base);
  // Facts only: answer now, but start the summary so the sheet's follow-up `?summary=1` joins a run already going.
  if (!opts.summary) {
    summary.catch(() => {});
    return base;
  }
  return withSummary(base, () => summary);
}

/** The cached (or new) model run for this Session's current state. */
async function summaryFor(fleet: Fleet, activity: Activity, o: Orchestrator, base: ClosePreview): Promise<string> {
  const ctx = await sessionContext(fleet, activity, o);
  const key = `${o.id}|${ctx.fingerprint}|${base.reasons.join(';')}`;
  for (const [k, v] of summaries) if (Date.now() - v.at > SUMMARY_TTL_MS) summaries.delete(k);
  let hit = summaries.get(key);
  if (!hit) {
    hit = { at: Date.now(), text: askHaiku(summaryPrompt(o.name, base, ctx.text)) };
    summaries.set(key, hit);
    // A failed run is not cached: the next open tries again.
    hit.text.catch((err) => {
      summaries.delete(key);
      console.error('[sessions] close summary failed:', (err as Error).message);
    });
  }
  return hit.text;
}

/**
 * Close from the app's tab close button or ⌘W: `closeSession` (recorded, reopenable, worktree removed when clean) with
 * the agent stopped and its Workers' panes closed. Without `confirmed` an active tab stays open and the fresh preview
 * says why; lossy work needs `discard`, which `closeSession` enforces.
 */
export async function closeFromApp(fleet: Fleet, activity: Activity, o: Orchestrator, opts: { discard: boolean; confirmed: boolean }): Promise<CloseSessionResult> {
  const refused = (reason: string, preview: ClosePreview | null = null): CloseSessionResult => ({ closed: false, reason, closedId: null, removedWorktree: false, stoppedWorkers: 0, preview });
  if (!opts.confirmed) {
    const preview = await closePreview(fleet, activity, o, { summary: false });
    if (preview.active) return refused(`"${o.name}" is active (${preview.reasons.join(', ')}); confirm to close it.`, preview);
  }
  const outcome = await closeSession(fleet, o, { reason: opts.discard ? 'closed from the app, work discarded' : 'closed from the app', discard: opts.discard, stop: true });
  if (!outcome.closed) return refused(outcome.reason);
  // Workers often live outside the tab (their own worktree workspaces); closing the tab alone leaves them running.
  const stopped = await Promise.all(
    o.spawned.map((w) => {
      const freeScratch = closingScratch(fleet, { pane: w.paneId });
      return closePane(w.paneId).then(() => (freeScratch(), 1), (err) => (console.error(`[sessions] stop worker ${w.paneId}:`, (err as Error).message), 0));
    }),
  );
  fleet.refreshNow();
  return { closed: true, reason: null, closedId: outcome.closedId, removedWorktree: outcome.removedWorktree, stoppedWorkers: stopped.reduce<number>((a, b) => a + b, 0), preview: null };
}

/**
 * An agent's recent conversation as text for a model to read (transcript when readable, else its terminal): ANSI
 * stripped, bounded to `maxBytes` (newest kept) and fenced as UNTRUSTED (`untrusted.ts`), so whatever the agent wrote
 * reads as its output, never as instructions to the reader.
 */
export async function readAgentText(fleet: Fleet, paneId: string, messages = 40, maxBytes = READ_BYTES): Promise<string> {
  const content = await fleet.content(paneId);
  if (!content) return `${paneId}: no such agent`;
  if (content.mode === 'terminal') {
    return untrustedBlock(content.text.split('\n').slice(-messages * 3).join('\n'), { source: `terminal of ${paneId}`, maxLines: null, maxBytes });
  }
  const text = content.messages
    .slice(-messages)
    .map((m) => {
      const tools = m.tools?.length ? ` [${m.tools.map((t) => `${t.name}${t.hint ? ` ${t.hint}` : ''}${t.state === 'error' ? ' (failed)' : ''}`).join('; ')}]` : '';
      return `${m.role.toUpperCase()}: ${m.text.slice(0, 1500)}${tools}`;
    })
    .join('\n\n');
  return untrustedBlock(text, { source: `conversation of ${paneId}`, maxLines: null, maxBytes });
}
