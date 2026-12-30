import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PrCtaPrefs, RepoPr } from '@shephrd/shared';
import type { Agent, AgentStatus, AttentionCleared, AttentionFailureCode, AttentionFixProblem, AttentionFixResult, AttentionItem, AttentionMedia, AttentionPr, ChatMessage, OutcomeDecisionKind, Orchestrator, PrSessionLink, RequestRecord, ServerEvent, SessionPr, WorkspacePrs } from '@shephrd/shared';
import { SUPERVISOR_ID } from '@shephrd/shared';
import { screenIsStale } from '../cloud/link-card.ts';
import type { Fleet } from '../fleet.ts';
import { db } from '../store/db.ts';
import type { PromptParser } from '../prompts/parse.ts';
import { promptCard } from '../prompts/pending.ts';
import { stuckPrompts } from '../prompts/stuck.ts';
import { secretCard, secretRequests } from '../secrets/requests.ts';
import type { WorkspaceAgents } from './agent.ts';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { setPlanStatus } from './plan-registry.ts';
import { getRequest, listChatRequests, listRequests, requestForSession, saveRequest } from './ledger.ts';
import { feedbackProgress, fixRequestFor, listFeedback } from './feedback.ts';
import { anchorMessage, answerItem, decisionItem, pendingChat, resolveDecision } from './chat-cards.ts';
import { checksOf, countChecks, cachedRepoPr, cachedWorkspaceRepoPrs, forceWorkspaceRepoPrs, repoGroups } from './repo-prs.ts';
import { allCtaPrefs, isReviewing, prCtas, prefsFor, rerunDone, type CtaFacts } from './pr-ctas.ts';
import { closedCardText, getMemory, recentClosures, sweepLine, type SweepOwner } from './pr-sweep.ts';
import { agentSessionRows, sessionsByBranch } from './session-tracker.ts';
import { betterSource, MAX_SESSION_PRS, openedPrUrls, orderPrs, pool, toSessionPr, type PrSource } from './session-prs.ts';
import { settleRequests } from './request-settle.ts';
import { friendlyMergeError, gateMerge, mergeBlocker, mergeChoice, mergeDetail, mergeApproval, mergeFailureCode, OTHER_REPO, pickCardPr, prRefUrls, settled } from './merge-gate.ts';
import { asksUser, markActed, markDone, onActed, phaseOf, showsCards, stillRunning } from './phase.ts';
import { closeSession, closeTarget, sendToSession, unsaved } from './sessions.ts';
import { nomacLowNow } from '../cloud/nomac.ts';
import { keptCard } from '../worktrees/sweep.ts';
import { activeInfra, infraCardText, probePr } from './actions-infra.ts';
import { ciNote, headShaOf, mayPassInfraFailures, noteCardHead, passRecord, recordCardApproval, recordPass, revokeApproval } from './merge-approvals.ts';
import { worktreeSweep } from '../worktrees/live.ts';
import { applyDecision, approvalMessage, inDeliveryGrace, autoCloseReason, awaitingUser, closeReady, decisionPrompt, decisionReport, decisionsFor, deliveryTitle, isPlanStep, OutcomeError, outcomeOf, ownPrs } from './outcomes.ts';
import { closedTab, getClosed, listClosed, reopenSession, wasReopened } from './archive.ts';
import { deliverWhenReady } from '../herdr/client.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { closedForGood, follow, resolveTarget, retarget, type TargetSources } from './card-targets.ts';
import { blockedSame, isActive, MAX_AUTO, Recovery, type RecoveryRow, type RecoveryTarget } from './recovery.ts';
import { learnDecision, learnOutcome } from '../memory/learn.ts';
import { artifactMedia, mergeMedia, prBodyMedia, type PrMedia } from '../media/media.ts';
import { cardPrMedia, persistCardMedia } from '../media/chat-media.ts';
import { cacheGithubImages, githubCardImage, githubMediaEvents } from '../media/github-media.ts';
import { artifactDir, getArtifact } from '../artifacts/store.ts';
import { headlessEnv, spawnHeadless, prInScope, prRepo, reposResolved, workspaceRepos } from './scope.ts';
import { CardText, HEADLINE_MAX } from './card-text.ts';
import { allSettled, clearedEntry, clearedFor, clearsOnMerge, endedRequest, saveCleared } from './cleared.ts';
import { cardSink } from './chat-ask.ts';
import { adoptSnooze, deleteSnooze, expireSnoozes, getSnooze, saveSnooze, snoozesFor, splitSnoozed, validUntil, wakeSession } from './snooze.ts';

/**
 * "Needs you": the right column of the Workspace agent tab. Rebuilt whenever the fleet changes (debounced) and every
 * minute for PR state, and pushed as an `attention` event per Workspace when it changed.
 *
 * - `approval`: the Workspace agent is waiting on your answer.
 * - `blocked`: a Project, Session or Worker is blocked (with the parsed question and its options when available).
 *   Also an agent's `request_secret` (`vault:<id>`, with `secret`): a paste field for an API key (secrets/).
 * - `pr`: an open PR from a request in the ledger or a Project's plan: title, +/−, checks, author (`gh pr view`).
 * - `plan` / `ops` / `answer`: a Session delivered its non-PR outcome (`report_to_workspace` `delivered`): the plan to
 *   approve or send back, the ops step to do or result to check (Done / Retry), the answer to read (Got it). One per
 *   request, until you decide (`decide`).
 * - Chat cards (chat-cards.ts): a question the Workspace agent answered in its chat (`answer_question`, an `answer`
 *   card per answer, `outcome:<id>`, never folded together), and a decision it asked the user for
 *   (`ask_decision`, an `approval` card `ask:<id>` with quick replies). From `listChatRequests`, not the Session window.
 * - `done` (shown as "X is asking you"): a Project ended a turn with a question for you. A turn ending is not the work
 *   being finished, so a plain turn end, or one while `stillRunning`, makes no card: the Workspace agent hears it as a
 *   report. Delivered work shows as its PR card, and a Session whose PRs all merged is closed automatically.
 *
 * Dismissals are stored with a fingerprint (the PR's head state, the reply's text), so the same thing stays dismissed
 * but a new turn or a new PR state shows again.
 *
 * Kept current (card-targets.ts): every card's tab and pane are checked against the live fleet whenever the list is
 * built, served, or the fleet changes, so a card follows a reopened Session and opens a closed one's transcript instead
 * of a pane that is gone. A delivered outcome whose Session closed as done (`closeReady`) leaves. The list is rebuilt
 * when you message a Session (`onActed`), when a card's agent writes to its transcript (`messages`), and on any fleet
 * change (a turn end, a prompt answered in the terminal, a tab closing or reopening, a report).
 *
 * Snoozed (snooze.ts, `POST /attention/snooze`): a snoozed card is left out of the list (so out of badges and pushes)
 * and published as the event's `snoozed` list instead, until its time is up or the thing behind it changes. The same
 * re-evaluation hooks wake it early: messaging its Session (`onActed`), its Session reporting (`reported`), and a
 * rebuild that finds a new question, delivery or PR state.
 *
 * Recovering (recovery.ts): a card whose action failed for a reason its Session can fix is left out of the list too, and
 * published as `recovering` while that Session (asked once) is on it. It comes back with Merge once GitHub shows the
 * failed check passing, or as the one card that says what was tried and what the user must do.
 *
 * Cross-repo PRs: a PR a Session lists in its plan that belongs to another repo is carded in the open Workspace that owns
 * that repo (`routedClaims`, `originWorkspaceId`), where Merge passes the scope check. With no such Workspace open the
 * card stays, without Merge (`OTHER_REPO`).
 */

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;

db.exec(`
  CREATE TABLE IF NOT EXISTS attention_done (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attention_dismissed (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS attention_settled (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL);
`);

/**
 * Connection cards (`cloud-link:<pane>:<state>`) are gone: Shephrd reattaches a cloud tab itself and tells the Workspace
 * agent when it can't (cloud/link-card.ts). One an older build stored (done, dismissed or settled rows) goes on upgrade.
 */
export function clearCloudLinkCards(): number {
  let n = 0;
  for (const t of ['attention_done', 'attention_dismissed', 'attention_settled']) n += Number(db.prepare(`DELETE FROM ${t} WHERE id LIKE 'cloud-link:%'`).run().changes);
  return n;
}
clearCloudLinkCards();

/** PRs whose head is in a fork: its branch name says nothing about the Sessions here. */
const forkPrs = new Set<string>();
const prCache = new Map<string, { at: number; pr: AttentionPr | null }>();
/** When each merged PR merged (ms epoch), from `gh`; kept here as the wire PR doesn't carry it. Auto-close compares it to your prompts. */
const prMergedAt = new Map<string, number>();
/** Told each time a PR read as merged (`gh pr view`): only PRs a card or Session tracks are read, so this is not every merge on GitHub. */
export type PrMergedListener = (pr: AttentionPr, merged: { at: number; sha: string | null }) => void;
const prMergedListeners = new Set<PrMergedListener>();
export function onPrMerged(fn: PrMergedListener): () => void {
  prMergedListeners.add(fn);
  return () => void prMergedListeners.delete(fn);
}
/** The `gh pr view` running for each PR, so a burst of reads (cards coming into view on two apps) makes one call. */
const prInflight = new Map<string, Promise<AttentionPr | null>>();
/** How fresh a card's PR is when it comes into view (`GET /attention/pr-status?id=`). */
export const PR_STATUS_MAX_AGE_MS = 15_000;
/** How long a "✓ Merged" / "Closed" card stays if you never dismiss it. */
const SETTLED_TTL_MS = 24 * 60 * 60_000;

/**
 * Idea cards (ideas/pipeline.ts): "Needs you" for ideas, which belong to no Workspace. They are published by the
 * pipeline itself (the `attention` event with `workspaceId: "ideas"`, each card with `ideaId`); this is only the hook
 * that lets `decide` (`POST /attention/outcome`) answer an `idea:<id>:<item>` card. Set when the pipeline starts.
 */
export const ideaCards: {
  decide: ((id: string, kind: OutcomeDecisionKind, note: string | null) => Promise<{ decision: string; sentTo: string | null }>) | null;
} = { decide: null };

// ---- Situation summaries ------------------------------------------------------------------

/** Two plain sentences per card, written once by a small model; kept in SQLite so a restart doesn't rewrite them. */
const situations = new Map<string, string | 'pending'>();
db.exec(`CREATE TABLE IF NOT EXISTS attention_situations (key TEXT PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL)`);
for (const r of db.prepare(`SELECT key, text FROM attention_situations ORDER BY at DESC LIMIT 500`).all() as { key: string; text: string }[]) situations.set(r.key, r.text);

/**
 * Write the "situation" paragraph for a card: what the session is working on and why it needs you, from its request and
 * its recent conversation. One tool-less Haiku turn through the Agent SDK (your Claude Code login), not persisted as a
 * session. Returns the cached text, or null while it is being written (`onReady` fires when it is).
 */
const ASK: Record<'blocked' | 'pr' | 'done', string> = {
  blocked: '(1) what the agent is working on, (2) why it is stuck and what the choice is about.',
  pr: '(1) what this pull request does, in user terms, (2) where it stands (checks, review, draft) and what the user needs to do: review, test something, or merge.',
  done: '(1) where the agent stands right now (never call it finished or done unless the context says its PR merged), (2) the exact question it is asking the user.',
};

function situation(kind: keyof typeof ASK, key: string, context: string, onReady: () => void): string | null {
  // v2: short, decision-first situations (≤ 140 chars); the longer v1 texts are written again.
  key = `v2|${key}`;
  const hit = situations.get(key);
  if (hit && hit !== 'pending') return hit;
  if (hit === 'pending') return null;
  situations.set(key, 'pending');
  void (async () => {
    let out = '';
    try {
      const q = query({
        prompt:
          `Write the situation for a "Needs you" card about a coding agent, read by a busy person deciding what to do. One or two short sentences in plain words, ${HEADLINE_MAX} characters at most in all, like texting a smart friend: ${ASK[kind]} Name a PR by its number; no commit hashes, branch names, file paths, IDs or tool names unless the user needs them to decide. Use only what the context says. No preamble, no markdown, no lists.\n\n` +
          context,
        options: { model: 'haiku', maxTurns: 1, tools: [], persistSession: false, settingSources: [], env: headlessEnv(), spawnClaudeCodeProcess: spawnHeadless },
      });
      for await (const m of q) {
        if (m.type === 'result' && m.subtype === 'success') out = m.result.trim();
      }
    } catch (err) {
      console.error('[attention] situation summary failed:', (err as Error).message);
    }
    if (out) {
      situations.set(key, out);
      db.prepare(`INSERT OR REPLACE INTO attention_situations (key, text, at) VALUES (?, ?, ?)`).run(key, out, Date.now());
    } else situations.delete(key);
    if (situations.size > 500) situations.delete(situations.keys().next().value!);
    onReady();
  })();
  return null;
}
const PR_TTL_MS = 90_000;
/** A merged or closed PR hardly changes: the Pull requests list reads it again at most this often. */
const SETTLED_PR_TTL_MS = 10 * 60_000;
/** A Project is auto-closed only after its lead has been quiet this long (so a just-merged PR isn't mid-conversation). */
const AUTO_CLOSE_QUIET_MS = 60_000;

const defaultBranches = new Map<string, string>();
/** The repo's default branch (`origin/HEAD`), else `main`. */
export async function defaultBranch(root: string | null): Promise<string> {
  if (!root) return 'main';
  const hit = defaultBranches.get(root);
  if (hit) return hit;
  const b = await run('git', ['-C', root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { timeout: 5000 }).then(
    (r) => r.stdout.trim().replace(/^origin\//, '') || 'main',
    () => 'main',
  );
  defaultBranches.set(root, b);
  return b;
}

/** The images and videos in each PR's body, read with its status (`prInfo`). */
/** How often a Workspace's requests are settled against their Sessions and PRs (`settleLedger`). */
const SETTLE_EVERY_MS = 60_000;
const prMediaCache = new Map<string, PrMedia[]>();

/** The QA media a PR's body shows (empty until `prInfo` has read it). */
export const prMedia = (url: string): PrMedia[] => prMediaCache.get(url) ?? [];

/**
 * A PR's status from `gh pr view`, cached: at most `maxAgeMs` old (90 s for the feed; `PR_STATUS_MAX_AGE_MS` when a
 * card comes into view). Concurrent reads of one PR share one `gh` call. `settledMaxAgeMs` is how old a merged or closed
 * PR may be: the same as `maxAgeMs` unless the caller says otherwise.
 */
export async function prInfo(url: string, maxAgeMs = PR_TTL_MS, settledMaxAgeMs = maxAgeMs): Promise<AttentionPr | null> {
  const hit = prCache.get(url);
  // Only a caller that asks for it (the Pull requests list) lets a settled PR rest longer. Cards, auto-close and recovery
  // read a merged or closed PR as often as an open one, so a PR reopened on GitHub is seen as soon as it was before.
  const ttl = settled(hit?.pr) ? settledMaxAgeMs : maxAgeMs;
  if (hit && Date.now() - hit.at < ttl) return hit.pr;
  const running = prInflight.get(url);
  if (running) return running;
  const read = readPr(url).finally(() => prInflight.delete(url));
  prInflight.set(url, read);
  return read;
}

/** A PR as `prInfo` last read it, never calling `gh`: undefined when it was never read, null when the read failed. */
export const cachedPr = (url: string): AttentionPr | null | undefined => prCache.get(url)?.pr;
headShaOf.fn = (url) => prCache.get(url)?.pr?.headSha ?? null;

/** When a PR merged (ms epoch), once read as merged. */
export const prMergedAtOf = (url: string): number | null => prMergedAt.get(url) ?? null;

async function readPr(url: string): Promise<AttentionPr | null> {
  let pr: AttentionPr | null = null;
  try {
    const { stdout } = await run('gh', ['pr', 'view', url, '--json', 'number,title,additions,deletions,author,state,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,headRepository,headRepositoryOwner,isCrossRepository,baseRefName,headRefName,headRefOid,mergeCommit,mergedAt,updatedAt,body,files'], {
      timeout: 15_000,
      env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' },
    });
    const j = JSON.parse(stdout);
    const checks: { conclusion?: string; state?: string; status?: string }[] = j.statusCheckRollup ?? [];
    const counts = countChecks(checks);
    pr = {
      url,
      number: j.number ?? null,
      repo: url.match(/github\.com\/([^/]+\/[^/]+)\/pull/)?.[1] ?? null,
      title: j.title ?? url,
      additions: j.additions ?? null,
      deletions: j.deletions ?? null,
      author: j.author?.login ?? null,
      state: j.state === 'MERGED' ? 'merged' : j.state === 'CLOSED' ? 'closed' : j.isDraft ? 'draft' : 'open',
      checks: checksOf(checks),
      reviewDecision: j.reviewDecision || null,
      mergeable: j.mergeable === 'MERGEABLE' ? true : j.mergeable === 'CONFLICTING' ? false : null,
      mergeState: typeof j.mergeStateStatus === 'string' && j.mergeStateStatus ? j.mergeStateStatus : null,
      readAt: Date.now(),
      base: j.baseRefName ?? null,
      head: j.headRefName ?? null,
      headSha: typeof j.headRefOid === 'string' ? j.headRefOid : null,
      checkCounts: checks.length ? counts : null,
      updatedAt: j.updatedAt ? Date.parse(j.updatedAt) || null : null,
    };
    const mergedAt = typeof j.mergedAt === 'string' ? Date.parse(j.mergedAt) : NaN;
    if (pr.state === 'merged' && Number.isFinite(mergedAt)) {
      prMergedAt.set(url, mergedAt);
      const sha = typeof j.mergeCommit?.oid === 'string' ? j.mergeCommit.oid : null;
      for (const fn of prMergedListeners) {
        try {
          fn(pr, { at: mergedAt, sha });
        } catch {
          /* a listener must not break the PR read */
        }
      }
    }
    // Repo files are read at the merge commit once merged (the branch may be deleted), else at the head commit.
    if (j.isCrossRepository === true) forkPrs.add(url);
    const ref = (typeof j.mergeCommit?.oid === 'string' && j.mergeCommit.oid) || (typeof j.headRefOid === 'string' && j.headRefOid) || pr.head || null;
    const media = prBodyMedia(typeof j.body === 'string' ? j.body : '', pr.repo, pr.head ?? null, ref, Array.isArray(j.files) ? j.files.flatMap((f: { path?: unknown }) => (typeof f?.path === 'string' ? [f.path] : [])) : []);
    prMediaCache.set(url, media);
    // A private repo's images don't load in the apps without a token: fetch them here with the user's GitHub login and
    // store them (github-media.ts). The cards rebuild when one lands (`githubMediaEvents`).
    void cacheGithubImages(media);
  } catch {
    pr = null;
  }
  prCache.set(url, { at: Date.now(), pr });
  return pr;
}

/**
 * Squash-merge a PR on the remote — the Workspace agent's `merge_pr`. Merges only an open, non-draft, mergeable PR
 * whose checks pass (or has none); otherwise returns why, so the agent sends its Session to fix it.
 *
 * `cwd` is the Workspace root: a PR outside the Workspace's own repo (`scope.ts` `workspaceRepos`) is refused before
 * `gh` is asked anything, and so is every PR URL when the repo is unknown (no GitHub remote). Without a `cwd` there is
 * no Workspace to check against, so nothing is merged.
 */
/**
 * Told when the agent's `merge_pr` merges a PR (or finds it merged): `Attention` clears the cards it covered at once,
 * into the history (cleared.ts), instead of waiting for the next PR-status read. Set by the `Attention` constructor.
 */
export const prMerged: { fn: ((pr: AttentionPr) => void) | null } = { fn: null };

/** NoMac's low-budget reading (cloud/nomac.ts `nomacLowNow`); replaced by tests, which must not run the CLI. */
export const nomacLow: { fn: typeof nomacLowNow } = { fn: nomacLowNow };

/**
 * The background fetch of a card's GitHub images (`cacheGithubImages`, github-media.ts), run by `mediaFor` so an image
 * a Session attached by `url` — a user-attachments or blob link in a report's `media` — is fetched like the PR body's
 * images are (readPr). Replaced by tests.
 */
export const cardGithubCache: { fn: (list: readonly AttentionMedia[]) => unknown } = { fn: (l) => void cacheGithubImages(l) };

export async function mergePr(ref: string, cwd?: string): Promise<{ merged: boolean; url?: string; reason?: string; output?: string; approval?: 'auto' | 'user' }> {
  let url = ref.trim();
  if (!cwd) return { merged: false, reason: 'No Workspace repo to check this PR against; refusing to merge.' };
  const scope = await workspaceRepos(cwd);
  if (/^https?:\/\//.test(url) && !prInScope(url, scope)) return { merged: false, url, reason: foreignReason(url, scope) };
  if (!/^https?:\/\//.test(url)) {
    const n = url.replace(/^#/, '');
    try {
      url = (await run('gh', ['pr', 'view', n, '--json', 'url', '--jq', '.url'], { cwd, timeout: 15_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } })).stdout.trim();
    } catch (err) {
      return { merged: false, reason: `Couldn't find PR ${ref}: ${(err as Error).message.slice(0, 200)}` };
    }
  }
  // A number resolves in the Workspace's checkout, but check the URL gh gave back too.
  if (!prInScope(url, scope)) return { merged: false, url, reason: foreignReason(url, scope) };
  prCache.delete(url);
  const pr = await prInfo(url);
  if (!pr) return { merged: false, url, reason: 'gh could not read that PR.' };
  if (pr.state === 'merged') {
    prMerged.fn?.(pr);
    return { merged: true, url, output: 'already merged' };
  }
  if (pr.state !== 'open') return { merged: false, url, reason: `It is ${pr.state}.` };
  // The one way past failing checks: the user approved THIS PR at THIS head commit on a card and every failing check is an
  // Actions job that never started (merge-approvals.ts). Anything else keeps the refusal.
  let pass: Extract<Awaited<ReturnType<typeof mayPassInfraFailures>>, { ok: true }> | null = null;
  if (pr.checks === 'failing') {
    const verdict = await mayPassInfraFailures(pr);
    if (!verdict.ok) return { merged: false, url, reason: verdict.reason };
    pass = verdict;
  }
  if (pr.checks === 'pending') return { merged: false, url, reason: 'Checks are still running: add a routine and merge when green.' };
  if (pr.mergeable === false) return { merged: false, url, reason: 'It has conflicts with its base: send the Session to rebase and push.' };
  const method = process.env.SHEPHRD_MERGE_METHOD ?? 'squash';
  const record = pass ? passRecord(pass.approval, pass.infra, url) : null;
  let out: { stdout: string; stderr: string };
  try {
    // The record goes in the squash commit body too (a rebase merge has no body to put it in). A merge past failing checks
    // is pinned to the approved head: a push after the check makes `gh` refuse instead of merging unapproved code.
    const body = record && method !== 'rebase' ? ['--body', record] : [];
    const pin = pass ? ['--match-head-commit', pass.approval.sha] : [];
    out = await run('gh', ['pr', 'merge', url, `--${method}`, ...pin, ...body], { timeout: 60_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
  } catch (err) {
    return { merged: false, url, reason: (err as Error).message.slice(0, 400) };
  }
  // The PR is merged. What follows (the ledger note, the PR comment) never turns that into a failure: log it.
  prCache.delete(url);
  if (pass && record) {
    try {
      recordPass(pass.approval, pass.infra, url);
    } catch (err) {
      console.error('[merge_pr] merged', url, 'but the ledger note failed:', (err as Error).message);
    }
    await run('gh', ['pr', 'comment', url, '--body', record], { timeout: 30_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } }).catch((err: Error) => console.error('[merge_pr] merged', url, 'but the PR comment failed:', err.message));
  }
  prMerged.fn?.({ ...pr, state: 'merged' });
  return { merged: true, url, output: (out.stdout || out.stderr).trim(), approval: mergeApproval(pr.base) };
}

/**
 * A refused or failed card Merge, as `POST /attention/merge` answers it (`AttentionMergeError`): one plain line, `gh`'s
 * own words for Details, and the card with its PR read again.
 */
export class MergeError extends Error {
  detail: string | null;
  item: AttentionItem | null;
  /** The recovery this failure is in (recovery.ts): the card says it. */
  recoveryId: string | null;
  constructor(message: string, detail: string | null, item: AttentionItem | null, recoveryId: string | null = null) {
    super(message);
    this.detail = detail;
    this.item = item;
    this.recoveryId = recoveryId;
  }
}

function foreignReason(url: string, scope: ReadonlySet<string>): string {
  const mine = scope.size ? [...scope].join(' or ') : 'unknown (no GitHub remote)';
  return `Refused: ${url} is in ${prRepo(url) ?? 'another repo'}, not this Workspace's repo (${mine}). Merge it from its own Workspace.`;
}

const ago = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** The end of a reply (where its question is), without markdown noise. */
function tail(text: string, n = 420): string {
  const t = text.replace(/```[\s\S]*?```/g, '').replace(/[#*_`>]/g, '').replace(/\n{2,}/g, '\n').trim();
  return t.length > n ? `…${t.slice(-(n - 1))}` : t;
}
/** First paragraph-ish of a reply, without markdown noise: the card's summary. */
function summarise(text: string, n = 420): string {
  return ago(text.replace(/```[\s\S]*?```/g, '').replace(/[#*_`>]/g, '').replace(/\n{2,}/g, '\n').trim(), n);
}

/** How recovery.ts reaches a Session. Replaced by tests, so none of them ever writes to a live herdr pane. */
export const recoverySend: {
  send: (o: Orchestrator, prompt: string) => Promise<void>;
  reopen: (fleet: Fleet, closedId: string, prompt: string) => Promise<{ tabId: string; name: string | null }>;
} = {
  send: async (o, prompt) => void (await sendToSession(o, prompt, null)),
  reopen: async (fleet, closedId, prompt) => {
    const name = getClosed(closedId)?.name ?? null;
    const out = await reopenSession(fleet, closedId);
    deliverWhenReady(out.paneId, systemTurn('from the Workspace agent', prompt));
    markActed(out.tabId);
    return { tabId: out.tabId, name };
  },
};

/** `mergeBlocker` → the failure a card is recovered from without the user pressing anything. */
const AUTO_CODES: Record<string, AttentionFailureCode> = { conflicts: 'conflicts', 'checks failing': 'checks-failing', [OTHER_REPO]: 'foreign-repo' };

/** A Workspace's PR that a ledger request or a Session's plan names (not a transcript mention). */
interface PrClaim {
  title: string;
  requestId: string | null;
  orchestratorId: string | null;
  at: number;
  /** The Workspace the Session that claims it is in. */
  workspaceId: string;
}

export class Attention {
  private fleet: Fleet;
  private agents: WorkspaceAgents;
  private prompts: PromptParser;
  private emit: (ev: ServerEvent) => void;
  private last = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private items = new Map<string, AttentionItem[]>();
  /** Each Workspace's snoozed cards (snooze.ts), soonest to wake first. */
  private snoozedItems = new Map<string, AttentionItem[]>();
  /** Each Workspace's cards being recovered (recovery.ts): an agent is on them, nothing to do. */
  private recoveringItems = new Map<string, AttentionItem[]>();
  private recovery: Recovery;
  /** Rebuilds when the next snooze is up, so a card wakes on time rather than on the next minute tick. */
  private wakeTimer: NodeJS.Timeout | null = null;
  /**
   * An agent chat's messages, by pane (`agent:<workspaceId>` for the headless Workspace agent): set by routes.ts so a
   * chat card can find the message it links back to (`ChatAnchor.messageId`).
   */
  chatMessages: ((paneId: string) => Promise<ChatMessage[]>) | null = null;
  /** Whether each Orchestrator had an open PR at the last rebuild (for `phase`, which the fleet engine reads synchronously). */
  private openPr = new Map<string, boolean>();
  /** Each card's headline and check line (card-text.ts); a written headline landing rebuilds. */
  private cardText = new CardText(() => this.soon());

  /** A Project's phase for `/state` (Fleet calls this on every snapshot). */
  phase(o: Orchestrator) {
    return phaseOf(o, this.openPr.get(o.id) ?? false);
  }

  constructor(fleet: Fleet, agents: WorkspaceAgents, prompts: PromptParser, emit: (ev: ServerEvent) => void) {
    this.fleet = fleet;
    this.agents = agents;
    this.prompts = prompts;
    this.emit = emit;
    this.recovery = new Recovery({
      pr: prInfo,
      target: (row) => this.recoveryTarget(row),
      stillForeign: (row) => this.stillForeign(row),
      send: (o, prompt) => recoverySend.send(o, prompt),
      reopen: (closedId, prompt) => recoverySend.reopen(this.fleet, closedId, prompt),
      report: (ws, text) => this.agents.get(ws).report(text),
      changed: () => this.soon(),
    });
    fleet.on('event', (ev: ServerEvent) => {
      if (ev.type === 'state' || ev.type === 'state-patch') this.retargetAll();
      if (ev.type === 'state' || ev.type === 'state-patch' || ev.type === 'workspace-agent' || ev.type === 'request' || ev.type === 'plan') this.soon();
      // A card's agent said something (a commit, a push, a PR, an answer): its card may have changed.
      if (ev.type === 'messages' && ev.paneIds.some((p) => this.cardPanes.has(p))) this.soon();
    });
    // You (or the Workspace agent) sent a Session something: its cards wait for its next turn, now rather than later.
    onActed((orchestratorId, byUser) => {
      // You messaging a Session wakes its snoozed cards: they come back with its next turn. The Workspace agent's or
      // Shephrd's own nudges (recovery, liveness) don't: that would undo every snooze.
      if (byUser) wakeSession(orchestratorId);
      this.soon();
    });
    fleet.on('agent-status', (e: { orchestrator: Orchestrator; agent: Agent; from: AgentStatus; to: AgentStatus }) => this.onStatus(e));
    // A screen prompt was answered or changed: its card follows now, not on the next state change.
    stuckPrompts.onChange((pane) => {
      if (this.stuckShown.has(pane)) this.soon();
    });
    // A PR body image from GitHub was stored: its card can show it now.
    githubMediaEvents.on('stored', () => this.soon());
    // The agent's `merge_pr` merged a PR: the cards it covered go now, into the history.
    prMerged.fn = (pr) => void this.applyPr(pr);
    // The card tools compare a new card with the open ones and supersede the ones it covers (card-dedupe.ts, chat-ask.ts).
    cardSink.list = (ws) => this.list(ws);
    cardSink.supersede = (item, by) => this.supersede(item, by);
    cardSink.resolve = (ws, id, reason) => this.resolve(ws, id, reason);
    setInterval(() => this.soon(), 60_000);
    // The old `[sweep]` of stuck Sessions is gone: the Session health check (health.ts, a built-in reminder) replaced it.
    this.soon();
  }

  /** The list as served: each card's tab and pane checked against the fleet right now, not as of the last rebuild. */
  list(workspaceId: string): AttentionItem[] {
    const items = this.items.get(workspaceId) ?? [];
    return items.map((i) => retarget(i, this.targetsFor(i)));
  }

  /** A Workspace's cards an agent is fixing (`GET /workspaces/:id/attention/recovering`), retargeted like the list. */
  listRecovering(workspaceId: string): AttentionItem[] {
    return (this.recoveringItems.get(workspaceId) ?? []).map((i) => retarget(i, this.targetsFor(i)));
  }

  /** `targets` of the Workspace the card's Session lives in (a cross-repo PR's card is listed in another one). */
  private targetsFor(item: AttentionItem): TargetSources {
    return this.targets(item.originWorkspaceId ?? item.workspaceId);
  }

  /** Lead and Worker panes of the cards up now: a transcript change in one of them re-evaluates "Needs you". */
  private cardPanes = new Set<string>();

  /** What `card-targets.ts` checks a Workspace's cards against: its live tabs, the closed-tab archive and the ledger. */
  private targets(workspaceId: string): TargetSources {
    const ws = this.fleet.state.workspaces.find((w) => w.id === workspaceId);
    return { orchestrators: ws?.orchestrators ?? [], closedTab, request: getRequest };
  }

  /**
   * The fleet changed (a tab closed or reopened): re-point every card at once and push the lists that changed, without
   * waiting for the slower rebuild (PR reads, summaries) that follows.
   */
  private retargetAll() {
    for (const [wsId, items] of this.items) {
      const next = items.map((i) => retarget(i, this.targetsFor(i)));
      if (next.every((i, n) => i === items[n])) continue;
      this.items.set(wsId, next);
      this.publish(wsId, next);
    }
  }

  private publish(workspaceId: string, items: AttentionItem[], quiet: string[] = []) {
    // Snoozed cards' panes count too: a transcript change in one of them may wake it.
    const all = [...this.items.values(), ...this.snoozedItems.values(), ...this.recoveringItems.values()].flat();
    this.cardPanes = new Set(all.flatMap((i) => (i.paneId ? [i.paneId] : [])));
    for (const o of this.fleet.orchestrators()) if (all.some((i) => i.orchestratorId === o.id)) this.cardPanes.add(o.leadPaneId);
    const snoozed = this.snoozedItems.get(workspaceId) ?? [];
    const cleared = clearedFor(workspaceId);
    const recovering = this.recoveringItems.get(workspaceId) ?? [];
    const json = JSON.stringify({ items, snoozed, cleared, recovering });
    if (this.last.get(workspaceId) === json) return;
    this.last.set(workspaceId, json);
    this.emit({ type: 'attention', workspaceId, items, snoozed, cleared, recovering, ...(quiet.length ? { quiet } : {}) });
  }

  /** A Workspace's auto-dismissed cards, newest first (`GET /workspaces/:id/attention/cleared`, cleared.ts). */
  listCleared(workspaceId: string): AttentionCleared[] {
    return clearedFor(workspaceId);
  }

  /** A Workspace's snoozed cards (`GET /workspaces/:id/attention/snoozed`), retargeted like the list. */
  listSnoozed(workspaceId: string): AttentionItem[] {
    return (this.snoozedItems.get(workspaceId) ?? []).map((i) => retarget(i, this.targetsFor(i)));
  }

  /**
   * `POST /attention/snooze {id, until}`: hide a card until `until`. A card already snoozed gets the new time. It leaves
   * the list (and is pushed) at once.
   */
  snooze(id: string, until: number): { until: number; at: number } {
    const bad = validUntil(until);
    if (bad) throw new OutcomeError(400, bad);
    for (const [ws, list] of this.items) {
      const item = list.find((i) => i.id === id);
      if (!item) continue;
      const snooze = saveSnooze(item, until);
      this.items.set(ws, list.filter((i) => i.id !== id));
      const snoozed = [...(this.snoozedItems.get(ws) ?? []), { ...item, snooze }].sort((a, b) => a.snooze!.until - b.snooze!.until);
      this.snoozedItems.set(ws, snoozed);
      this.publish(ws, this.items.get(ws)!);
      this.armWake();
      return snooze;
    }
    for (const [ws, list] of this.snoozedItems) {
      const item = list.find((i) => i.id === id);
      if (!item) continue;
      const { snooze: _old, ...plain } = item;
      const snooze = saveSnooze(plain, until, getSnooze(id)?.at ?? Date.now());
      this.snoozedItems.set(ws, list.map((i) => (i.id === id ? { ...i, snooze } : i)).sort((a, b) => a.snooze!.until - b.snooze!.until));
      this.publish(ws, this.items.get(ws) ?? []);
      this.armWake();
      return snooze;
    }
    throw new OutcomeError(404, 'no such item');
  }

  /** `POST /attention/unsnooze {id}`: bring a snoozed card back now, without a notification (you asked for it). */
  unsnooze(id: string): boolean {
    const had = deleteSnooze(id);
    for (const [ws, list] of this.snoozedItems) {
      const item = list.find((i) => i.id === id);
      if (!item) continue;
      const { snooze: _s, ...plain } = item;
      this.snoozedItems.set(ws, list.filter((i) => i.id !== id));
      const next = [...(this.items.get(ws) ?? []), plain];
      this.items.set(ws, next);
      this.publish(ws, next, [id]);
      this.soon();
      return true;
    }
    if (had) this.soon();
    return had;
  }

  /** A Session reported (`/mcp/report`). */
  reported(orchestratorId: string, status?: string) {
    // Done after your last prompt makes a Session you talked to closable again (`autoCloseReason`).
    if (status === 'done' || status === 'delivered' || status === 'pr-opened') this.reportedDone.set(orchestratorId, Date.now());
    // A report doesn't wake its snoozed cards: what it changed on a card (a PR, a delivery, a turn) wakes that card.
    this.soon();
  }

  /** A Session reported: its recovery hears it (a `blocked` one hands the failure to you, recovery.ts). */
  recoveryReported(orchestratorId: string, r: { status: string; summary: string; needs: string | null; askCard: string | null }) {
    this.recovery.reported(orchestratorId, r);
  }

  /** Rebuild when the soonest snooze is up. */
  private armWake() {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    const next = Math.min(...[...this.snoozedItems.values()].flat().map((i) => i.snooze?.until ?? Infinity));
    if (!Number.isFinite(next)) return;
    // Capped so a long snooze re-arms instead of overflowing setTimeout (and the minute tick covers it anyway).
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.soon();
    }, Math.min(Math.max(next - Date.now(), 0) + 50, 60 * 60_000));
    this.wakeTimer.unref?.();
  }

  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runRebuild();
    }, 1000);
  }

  private inflight: Promise<void> | null = null;
  private runRebuild(): Promise<void> {
    const p: Promise<void> = this.rebuild()
      .catch((err) => console.error('[attention] rebuild failed:', (err as Error).message))
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  /**
   * Test seam: run the rebuild now instead of after the 1 s debounce, and resolve once none is pending or running (a rebuild
   * that schedules another is followed). Tests wait on this, never on a fixed sleep: a sleep is only right on a quiet machine.
   */
  async flush() {
    for (let i = 0; i < 10; i++) {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
        await this.runRebuild();
      } else if (this.inflight) await this.inflight;
      else return;
    }
  }

  /**
   * A Project or Session that ended a turn with a question for you leaves a card with that question. A plain turn end
   * makes none: it isn't "done", and the Workspace agent already hears about it as a report.
   */
  private async onStatus(e: { orchestrator: Orchestrator; agent: Agent; from: AgentStatus; to: AgentStatus }) {
    const o = e.orchestrator;
    if (o.level !== 'project' || e.agent.paneId !== o.leadPaneId) return;
    if (!(e.from === 'working' && (e.to === 'idle' || e.to === 'done'))) return;
    markDone(o.id);
    const reply = await this.fleet.lastMessage(o.leadPaneId).catch(() => null);
    if (!reply || stillRunning(o) || !asksUser(reply)) {
      // An older question card from this Project is answered or stale now.
      db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(`done:${o.id}`);
      this.soon();
      return;
    }
    const item: AttentionItem = {
      id: `done:${o.id}`,
      workspaceId: o.workspaceId,
      kind: 'done',
      title: `${o.name} is asking you`,
      // The question sits at the end of the reply: keep the tail.
      summary: tail(reply),
      at: Date.now(),
      orchestratorId: o.id,
      paneId: o.leadPaneId,
      requestId: o.session?.requestId ?? null,
      pr: null,
      options: [],
      actions: ['open', 'dismiss'],
    };
    db.prepare(`INSERT OR REPLACE INTO attention_done (id, workspace_id, json, at) VALUES (?, ?, ?, ?)`).run(item.id, item.workspaceId, JSON.stringify(item), item.at);
    // A new turn shows again even if the last one was dismissed.
    db.prepare(`DELETE FROM attention_dismissed WHERE id = ?`).run(item.id);
    this.soon();
  }

  /**
   * Close a spawned Session whose work is delivered: idle, nothing running, and every PR it has is merged (at least
   * one). Only when the Close check finds nothing that could be lost; otherwise the Workspace agent is told once and
   * nothing reaches "Needs you". Plain Project tabs you opened are never closed for you.
   *
   * Now (your auto-close rule): any Project or Session is closed without asking once its work is done and its PR is
   * merged to main — idle for a minute, nothing running, at least one PR, none still open, and every merged one went
   * into the default branch. Closing is reversible (`reopenSession`, the Closed list in the app), and a worktree with
   * anything unsaved stays on disk, so there is nothing to confirm. A tab you reopened is left alone.
   *
   * With outcomes (`outcomes.ts` `autoCloseReason`): that rule is the `pr` outcome's. A plan/ops/answer Session closes
   * on its own delivery instead (plan: once you approve it; ops/answer: once delivered and verified), never because a
   * supporting PR merged.
   */
  private autoCloseTried = new Set<string>();
  /** When each Session last reported done / delivered / pr-opened (in memory: after a restart it waits for a newer PR merge or report). */
  private reportedDone = new Map<string, number>();
  /** Sessions the Workspace agent was already told can't auto-close (unsaved work), so it hears it once. */
  private autoCloseRefused = new Set<string>();
  private async autoClose(o: Orchestrator) {
    const lead0 = o.agents.find((a) => a.paneId === o.leadPaneId);
    if (o.needsYou || o.status === 'working' || stillRunning(o) || this.autoCloseTried.has(o.id) || wasReopened(o.id, [lead0?.sessionId, lead0 ? this.fleet.transcriptSessionOf?.(lead0.paneId) : null])) return;
    // Claimed before any await: the rebuild fires this for every tick, so a second call must not slip in while the first reads PRs.
    this.autoCloseTried.add(o.id);
    try {
      await this.autoCloseNow(o);
    } finally {
      if (!this.autoCloseDone.has(o.id)) this.autoCloseTried.delete(o.id);
    }
  }
  /** Sessions this instance closed: they stay claimed, though the tab may linger in a stale snapshot. */
  private autoCloseDone = new Set<string>();
  private async autoCloseNow(o: Orchestrator) {
    const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
    if (lead && Date.now() - lead.lastActivityAt < AUTO_CLOSE_QUIET_MS) return;
    // Only this Session's own PRs decide: a sibling Session on the same request merging its PR closes nothing here.
    const prs = ownPrs(await this.prsOf(o), { branch: o.session?.branch ?? null, urls: await this.ownedPrUrls(o) });
    const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
    const outcome = outcomeOf(req, o.session?.outcome);
    // A non-PR Session with no PR and nothing delivered has nothing to decide on: skip the git lookup.
    if (outcome === 'pr' && !prs.length) return;
    const main = await defaultBranch(this.fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null);
    // Outcome first: a merged supporting PR never closes a plan/ops/answer Session; only its own delivery does.
    const reply = outcome === 'pr' ? await this.fleet.lastMessage(o.leadPaneId).catch(() => null) : null;
    const pulse = { asking: !!reply && asksUser(reply), userPromptAt: this.fleet.lastUserPromptAt?.(o.leadPaneId) ?? null, reportedDoneAt: this.reportedDone.get(o.id) ?? null };
    const reason = autoCloseReason(outcome, req, prs.map((p) => ({ ...p, mergedAt: prMergedAt.get(p.url) ?? p.updatedAt ?? null })), main, pulse, o.id);
    if (!reason) return;
    if (inDeliveryGrace(outcome, req)) return;
    // What a PR Session delivered, kept as a durable memory (a retry writes the same words, which `remember` dedupes).
    if (outcome === 'pr' && prs.length) {
      learnOutcome(o.workspaceId, req?.id ?? o.id, `Merged ${prs.map((p) => `PR #${p.number ?? '?'}${p.title ? ` "${p.title}"` : ''}`).join(', ')} from "${o.name}"`, req?.text ?? null);
    }
    try {
      const out = await closeSession(this.fleet, o, {
        reason,
        auto: true,
        prs: prs.map((p) => ({ url: p.url, number: p.number, state: p.state })),
      });
      if (out.closed) this.autoCloseDone.add(o.id);
      if (!out.closed) {
        // A delivered plan/ops/answer Session that can't close (work left in its worktree): say so once.
        if (outcome !== 'pr' && !this.autoCloseRefused.has(o.id)) {
          this.autoCloseRefused.add(o.id);
          this.agents.get(o.workspaceId).report(`"${o.name}" [${o.id}] is done (${reason}) but was not closed: ${out.reason}`);
        }
        return;
      }
      this.agents.get(o.workspaceId).report(
        `"${o.name}" [${o.id}] was closed automatically: ${reason}.${out.kept.length ? ` Its worktree stays on disk (${out.kept.join(', ')}).` : ''} Reopenable as ${out.closedId}.`,
      );
      this.fleet.refreshNow?.();
    } catch (err) {
      console.error(`[attention] auto-close ${o.id} failed:`, (err as Error).message);
    }
  }

  /**
   * Ship it or drop it: what the Session health check (health.ts) reads about a Project or Session's delivery — its
   * linked PRs (`gh pr view`), the unsaved work in its own worktree (`unsaved()`; the primary checkout is never counted),
   * and the question a blocked lead or Worker is asking (the parsed prompt), when there is one.
   */
  async shipFacts(o: Orchestrator): Promise<{ prs: AttentionPr[]; unsaved: string[]; prompt: string | null }> {
    const prs = await this.prsOf(o);
    const wt = await closeTarget(this.fleet, o);
    const dirty = wt.isWorktree ? await unsaved(wt.cwd) : [];
    let prompt: string | null = null;
    if (o.needsYou) {
      const lead = o.agents[0];
      const blockedPane = lead?.status === 'blocked' ? lead.paneId : (o.spawned.find((w) => w.status === 'blocked')?.paneId ?? null);
      const parsed = blockedPane && this.fleet.channel(blockedPane) ? await this.prompts.prompt(blockedPane).catch(() => null) : null;
      prompt = parsed?.status === 'ready' ? (parsed.prompt?.question ?? null) : null;
    }
    return { prs, unsaved: dirty, prompt };
  }

  /** Every PR linked to a Project or Session that `gh` could read. */
  private async prsOf(o: Orchestrator): Promise<AttentionPr[]> {
    return (await Promise.all((await this.prUrls(o)).map((u) => prInfo(u)))).filter((p): p is AttentionPr => !!p);
  }

  /** One open card by id, retargeted like the list (the card-reply path reads it; undefined for the Supervisor's own cards). */
  card(id: string): AttentionItem | null {
    return this.find(id);
  }

  dismiss(id: string): boolean {
    for (const list of this.items.values()) {
      const item = list.find((i) => i.id === id);
      if (!item) continue;
      this.drop(item);
      this.soon();
      return true;
    }
    return false;
  }

  /**
   * A newer card covers this one (card-dedupe.ts): it goes into the Cleared history as "superseded by …" and off the
   * list now, like a Dismiss. A chat decision's request is cancelled by the caller (chat-ask.ts `applySupersedes`).
   */
  supersede(item: AttentionItem, by: { card: string; title: string }) {
    const live = this.find(item.id) ?? item;
    if (!this.dismissed(live)) saveCleared(clearedEntry(live, 'superseded', [], Date.now(), by));
    const snoozed = getSnooze(live.id);
    this.drop(live);
    // The card that covers it takes over its snooze: re-asking something you snoozed doesn't bring it back.
    if (!snoozed) return;
    adoptSnooze(snoozed, by.card);
    this.snoozedItems.set(live.workspaceId, (this.snoozedItems.get(live.workspaceId) ?? []).filter((i) => i.id !== live.id));
  }

  /**
   * The Workspace agent's `resolve_card`: any open card in its Workspace (visible, snoozed or being recovered) goes into
   * the Cleared history as "Resolved by the Workspace agent: <reason>" and off the list now, recorded as dismissed, so
   * it stays gone until something new happens on it (its fingerprint changes: a new verdict, a new turn, a PR's new
   * state). Null for no such card in that Workspace.
   */
  resolve(workspaceId: string, id: string, reason: string): AttentionCleared | null {
    const lists = [this.items.get(workspaceId), this.snoozedItems.get(workspaceId), this.recoveringItems.get(workspaceId)];
    const item = lists.flatMap((l) => l ?? []).find((i) => i.id === id);
    if (!item) return null;
    const entry = clearedEntry(item, 'resolved', item.pr ? [item.pr] : [], Date.now(), undefined, reason.trim().slice(0, 300));
    saveCleared(entry);
    this.drop(item);
    this.snoozedItems.set(workspaceId, (this.snoozedItems.get(workspaceId) ?? []).filter((i) => i.id !== id));
    return entry;
  }

  /** Record a card as dismissed (it stays gone while it is the same thing) and take it off its list now. */
  private drop(item: AttentionItem) {
    const id = item.id;
    db.prepare(`INSERT OR REPLACE INTO attention_dismissed (id, fingerprint, at) VALUES (?, ?, ?)`).run(id, this.fingerprint(item), Date.now());
    if (item.kind === 'done') db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM attention_settled WHERE id = ?`).run(id);
    deleteSnooze(id);
    // Gone from the list now, not on the next rebuild (which may wait on `gh`).
    const ws = [...this.items.entries()].find(([, l]) => l.some((i) => i.id === id))?.[0] ?? item.workspaceId;
    const next = (this.items.get(ws) ?? []).filter((i) => i.id !== id);
    this.items.set(ws, next);
    for (const [w, l] of this.recoveringItems) this.recoveringItems.set(w, l.filter((i) => i.id !== id));
    this.publish(ws, next);
  }

  /**
   * Take a card off "Needs you" by itself and keep it in the history (cleared.ts): its PRs merged, or its request
   * ended. Pushed at once, so the apps drop it live. A card already dismissed is left alone (no second history entry).
   */
  private autoClear(item: AttentionItem, reason: AttentionCleared['reason'], prs: AttentionPr[]) {
    if (this.dismissed(item)) {
      db.prepare(`DELETE FROM attention_settled WHERE id = ?`).run(item.id);
      return;
    }
    saveCleared(clearedEntry(item, reason, prs));
    this.drop(item);
  }

  /** Every in-repo PR a card covers: a chat card's named PRs, a Session's linked PRs, else just its own. */
  private async coveredPrs(item: AttentionItem): Promise<string[]> {
    if (!item.pr) return [];
    let urls: string[] = [];
    if (item.chat) {
      const root = this.fleet.state.workspaces.find((w) => w.id === item.workspaceId)?.root ?? null;
      const scope = await workspaceRepos(root);
      urls = prRefUrls(item.chat.refs).filter((u) => prInScope(u, scope));
    } else if (item.kind === 'done' && item.orchestratorId) {
      const o = this.fleet.orchestrators().find((x) => x.id === item.orchestratorId);
      if (o) urls = await this.prUrls(o);
    }
    return [...new Set([item.pr.url, ...urls])];
  }

  /**
   * A card whose PR (`done`) just read as merged or closed — by anyone, here or on GitHub: cleared into the history when
   * every PR it covers is merged or closed (true; "Merged #n" when all merged, else "Closed #n"). Otherwise it stays
   * (false), and the next rebuild gives it its next open PR.
   */
  private async clearIfSettled(item: AttentionItem, done: AttentionPr): Promise<boolean> {
    if (!clearsOnMerge(item) || !settled(done)) return false;
    const urls = await this.coveredPrs({ ...item, pr: done });
    const read = new Map<string, AttentionPr | null>([[done.url, done]]);
    for (const u of urls) if (!read.has(u)) read.set(u, await prInfo(u));
    const how = allSettled(urls, (u) => read.get(u) ?? null);
    if (!how) return false;
    this.autoClear(item, how, urls.map((u) => read.get(u)!));
    return true;
  }

  /**
   * Merge a card's PR with `gh pr merge` (method from SHEPHRD_MERGE_METHOD: squash by default). You clicked Merge and
   * confirmed it, on the Mac or a paired phone. Any card with a PR (`AttentionItem.pr`): a PR card, a Session's blocked
   * or done card, a chat decision or answer that names one. `url`, when sent, must be the card's PR, so a confirm
   * never merges a different PR than the one it showed. The PR is re-read first and refused when it can't be merged
   * (`mergeBlocker`). Afterwards a chat card resolves itself (an answer is acknowledged, a decision is answered with its
   * merge choice), and the Workspace agent hears about it; a PR, done or blocked card goes on the next rebuild, and the
   * Session auto-closes as any merged one does.
   */
  async merge(id: string, url?: string | null, opts: { anyway?: boolean } = {}): Promise<string> {
    const item = this.find(id);
    if (!item?.pr) throw new MergeError('This card has no PR to merge.', null, null);
    const prUrl = item.pr.url;
    if (url && url !== prUrl) throw new MergeError("This card's PR changed. Look at it again before merging.", `That card's PR is ${prUrl}, not ${url}.`, item);
    const root = this.fleet.state.workspaces.find((w) => w.id === item.workspaceId)?.root ?? null;
    const scope = await workspaceRepos(root);
    if (!prInScope(prUrl, scope)) {
      const message = "Can't merge: that PR isn't in this Workspace's repo.";
      const detail = foreignReason(prUrl, scope);
      throw await this.recoverMerge({ ...item, mergeBlocker: OTHER_REPO }, item.pr, 'foreign-repo', message, detail);
    }
    const pr = await prInfo(prUrl, 0);
    if (pr) await this.applyPr(pr);
    if (!pr) throw new MergeError(friendlyMergeError(null, ''), 'gh could not read that PR.', this.find(id));
    if (pr.state === 'merged') {
      this.resolveMerged(item, pr);
      return 'already merged';
    }
    const blocker = mergeBlocker(pr);
    // "Merge anyway": the press is the user's approval of this PR at the head the card showed, and then the same gate
    // as `merge_pr` decides (merge-approvals.ts `mayPassInfraFailures`), so a card can't merge what `merge_pr` would refuse.
    let pass: Extract<Awaited<ReturnType<typeof mayPassInfraFailures>>, { ok: true }> | null = null;
    if (blocker === 'checks failing' && opts.anyway) {
      if (!item.pr.headSha || item.pr.headSha !== pr.headSha) throw new MergeError("This PR changed since the card showed it. Look at it again before merging.", null, this.find(id));
      const approval = recordCardApproval(item, pr);
      const verdict = approval ? await mayPassInfraFailures(pr) : null;
      if (!verdict?.ok) {
        if (approval) revokeApproval(approval);
        throw new MergeError(`Can't merge anyway: ${verdict?.reason ?? 'the PR head is unknown.'}`, null, this.find(id));
      }
      pass = verdict;
    } else if (blocker) {
      throw await this.recoverMerge(item, pr, mergeFailureCode(pr, ''), friendlyMergeError(pr, ''), null);
    }
    const method = process.env.SHEPHRD_MERGE_METHOD ?? 'squash';
    const record = pass ? passRecord(pass.approval, pass.infra, prUrl) : null;
    let out: { stdout: string; stderr: string };
    try {
      const body = record && method !== 'rebase' ? ['--body', record] : [];
      const pin = pass ? ['--match-head-commit', pass.approval.sha] : [];
      out = await run('gh', ['pr', 'merge', prUrl, `--${method}`, ...pin, ...body], { timeout: 60_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
    } catch (err) {
      // The press did not merge: it leaves no approval behind for `merge_pr` (a retry asks again).
      if (pass) revokeApproval(pass.approval);
      // Read it again at once: the card shows what is true now (conflicts, merged elsewhere), not what it showed.
      const e = err as Error & { stderr?: string };
      const raw = `${e.stderr || ''}\n${e.message}`.trim();
      const fresh = await prInfo(prUrl, 0);
      if (fresh) await this.applyPr(fresh);
      if (fresh?.state === 'merged') {
        this.resolveMerged(item, fresh);
        return 'already merged';
      }
      throw await this.recoverMerge(item, fresh ?? pr, mergeFailureCode(fresh, raw), friendlyMergeError(fresh, raw), mergeDetail(raw));
    }
    if (pass && record) {
      try {
        recordPass(pass.approval, pass.infra, prUrl);
      } catch (err) {
        console.error('[card merge] merged', prUrl, 'but the ledger note failed:', (err as Error).message);
      }
      await run('gh', ['pr', 'comment', prUrl, '--body', record], { timeout: 30_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } }).catch((err: Error) => console.error('[card merge] merged', prUrl, 'but the PR comment failed:', err.message));
    }
    this.mergedHere.add(prUrl);
    prCache.delete(prUrl);
    // Every card that carried it goes now, into the history (a card covering other open PRs stays with the next one).
    await this.applyPr({ ...pr, state: 'merged' });
    this.resolveMerged(item, pr);
    return (out.stdout || out.stderr).trim();
  }

  /**
   * A card's Merge failed (you pressed it): its Session is asked to fix it, once, or it becomes the card that says what
   * you must do (recovery.ts). Returns the refusal to answer with, carrying the card as the apps should show it now. A merged or closed PR, a network blip or
   * an unreadable PR starts nothing.
   */
  private async recoverMerge(item: AttentionItem, pr: AttentionPr, code: ReturnType<typeof mergeFailureCode> | 'foreign-repo', message: string, detail: string | null): Promise<MergeError> {
    const now = this.find(item.id) ?? item;
    if (code === 'merged' || code === 'closed' || code === 'network' || code === 'unreadable') return new MergeError(message, detail, this.find(item.id));
    const { sent } = this.recovery.begin({ item: now, workspaceId: item.originWorkspaceId ?? item.workspaceId, pr, action: 'merge', code, message, detail, reopen: true, ...(await this.ownership(now, pr)) });
    const row = await sent;
    this.soon();
    const out = gateMerge({ ...now, pr, mergeBlocker: item.mergeBlocker === OTHER_REPO ? OTHER_REPO : null, actions: [...now.actions], recovery: this.recovery.view(row) });
    // While an agent is on it there is nothing to press.
    if (isActive(row)) out.actions = out.actions.filter((a) => a !== 'merge');
    return new MergeError(message, detail, out, row.id);
  }

  /**
   * The Session a PR failure belongs to, in the Workspace its row is in and nowhere else: the live one on the PR's own
   * branch, the one whose request opened it, the one whose plan lists it. Then, for something you pressed on a card, the
   * card's own Session if it opened the PR or asked about it (`ownership`). Never a Session that only mentions the PR.
   */
  private recoveryTarget(row: RecoveryRow): RecoveryTarget {
    const src = this.targets(row.workspaceId);
    // Already sent: that Session, wherever its tab went.
    if (row.orchestratorId) return follow(row.orchestratorId, src);
    const own = this.prOwner(row.item.pr, row.prUrl, row.requestId, row.workspaceId, row.ownRepo);
    if (own) return own;
    if (!row.cardOwner) return { live: null, closedId: null };
    const t = follow(row.cardOwner, src);
    return t.live && t.live.level !== 'project' ? { live: null, closedId: null } : t;
  }

  /** What ties a card's PR to its Session: whether it is in that Workspace's repo, and the card's Session if it opened it or asked about it by name. */
  private async ownership(item: AttentionItem, pr: AttentionPr): Promise<{ ownRepo: boolean; cardOwner: string | null }> {
    const ws = item.originWorkspaceId ?? item.workspaceId;
    const ownRepo = prInScope(pr.url, await workspaceRepos(this.fleet.state.workspaces.find((w) => w.id === ws)?.root ?? null));
    const t = resolveTarget(item, this.targets(ws));
    if (item.chat && prRefUrls(item.chat.refs).includes(pr.url)) return { ownRepo, cardOwner: item.chat.anchor.orchestratorId ?? item.orchestratorId };
    const content = t.paneId ? await this.fleet.content(t.paneId).catch(() => null) : null;
    // Claude's own "Opened PR" record. Other harnesses' `prUrl` is any PR link in the text: a mention, not an opening.
    const opened = content?.mode === 'transcript' && content.messages.some((m) => m.role === 'system' && m.prUrl === pr.url && m.id.startsWith('pr:'));
    return { ownRepo, cardOwner: opened ? t.orchestratorId : null };
  }

  private prOwner(pr: AttentionPr | null, url: string, requestId: string | null, workspaceId: string, ownRepo: boolean): RecoveryTarget | null {
    const head = pr && ownRepo && !forkPrs.has(url) && pr.head !== pr.base ? pr.head : null;
    const src = this.targets(workspaceId);
    const projects = src.orchestrators.filter((o) => o.level === 'project');
    const onBranch = head ? projects.find((o) => o.session?.branch === head) : undefined;
    if (onBranch) return { live: onBranch, closedId: null };
    const req = requestId ? getRequest(requestId) : null;
    if (req && req.workspaceId === workspaceId && req.prs.some((p) => p.url === url)) {
      for (const s of [...req.sessions].reverse()) {
        const hit = follow(s.orchestratorId, src);
        if (hit.live || hit.closedId) return hit;
      }
    }
    const planned = projects.find((o) => [...(o.plan?.pullRequests ?? []), o.plan?.finalPr].some((p) => p?.url === url));
    return planned ? { live: planned, closedId: null } : null;
  }

  /** The open Workspace whose repo a PR is in (one per repo; the first in the fleet's order), or null. */
  private async repoOwner(url: string): Promise<string | null> {
    for (const w of this.fleet.state.workspaces) if (prInScope(url, await workspaceRepos(w.root))) return w.id;
    return null;
  }

  /** A `foreign-repo` row still stands: its Workspace still lists the PR, and no open Workspace owns its repo. */
  private async stillForeign(row: RecoveryRow): Promise<boolean> {
    if (await this.repoOwner(row.prUrl)) return false;
    if (this.prClaims(row.workspaceId).has(row.prUrl)) return true;
    // Dropped by its Session is fixed; dropped because the Session is gone is not.
    return !this.recoveryTarget(row).live;
  }

  /** The PRs a Workspace's ledger and its Sessions' plans claim, before scoping. */
  private prClaims(workspaceId: string): Map<string, PrClaim> {
    const out = new Map<string, PrClaim>();
    for (const r of listRequests(workspaceId, 40)) {
      for (const p of r.prs) out.set(p.url, { title: r.text, requestId: r.id, orchestratorId: r.sessions.at(-1)?.orchestratorId ?? null, at: r.updatedAt, workspaceId });
    }
    for (const o of this.fleet.state.workspaces.find((w) => w.id === workspaceId)?.orchestrators ?? []) {
      if (o.level !== 'project') continue;
      for (const p of o.plan?.pullRequests ?? []) {
        if (p.url && (p.state === 'review' || p.state === 'approved') && !out.has(p.url)) out.set(p.url, { title: p.title, requestId: o.session?.requestId ?? null, orchestratorId: o.id, at: o.plan!.updatedAt, workspaceId });
      }
    }
    return out;
  }

  /** Other Workspaces' claims on PRs in this Workspace's repo: their cards belong here, where they can be merged. */
  private async routedClaims(workspaceId: string): Promise<Map<string, PrClaim>> {
    const out = new Map<string, PrClaim>();
    for (const w of this.fleet.state.workspaces) {
      if (w.id === workspaceId) continue;
      const scope = await workspaceRepos(w.root);
      for (const [url, claim] of this.prClaims(w.id)) {
        if (!out.has(url) && !prInScope(url, scope) && (await this.repoOwner(url)) === workspaceId) out.set(url, claim);
      }
    }
    return out;
  }

  /**
   * Recovery for one Workspace's built cards: re-check the open rows, start the ones a card shows by itself (conflicts,
   * failing checks, a PR in the wrong Workspace) with a live Session that owns the PR, and split off the cards an agent
   * is on. An unresolved failure whose card wasn't built (its PR couldn't be read, it left the window) keeps its card.
   */
  private async recover(workspaceId: string, items: AttentionItem[]): Promise<{ visible: AttentionItem[]; recovering: AttentionItem[] }> {
    await this.recovery.tick(workspaceId);
    const root = this.fleet.state.workspaces.find((w) => w.id === workspaceId)?.root ?? null;
    // The re-check may have read a newer PR than the one the card was built with: a card never shows, or starts a
    // recovery for, a failure that is already over.
    const refresh = async (item: AttentionItem, maxAgeMs?: number) => {
      const fresh = item.pr && !settled(item.pr) ? await prInfo(item.pr.url, maxAgeMs) : null;
      if (!fresh || settled(fresh)) return;
      item.pr = fresh;
      gateMerge(item);
    };
    for (const item of items) await refresh(item);
    const origin = (i: AttentionItem) => i.originWorkspaceId ?? i.workspaceId;
    for (const item of items) {
      const code = item.kind === 'pr' && item.pr?.state === 'open' ? AUTO_CODES[item.mergeBlocker ?? ''] : undefined;
      if (!code || !item.pr || process.env.SHEPHRD_AUTO_RECOVERY === '0') continue;
      if (this.recovery.openAll().some((r) => r.prUrl === item.pr!.url && (isActive(r) || r.code === code)) || this.dismissed(item) || getSnooze(item.id)) continue;
      // A repo `gh` couldn't resolve may be the PR's own under an old name.
      if (code === 'foreign-repo' && !reposResolved(root)) continue;
      const { ownRepo } = await this.ownership(item, item.pr);
      const owner = this.prOwner(item.pr, item.pr.url, item.requestId, origin(item), ownRepo);
      // Nothing is reopened on its own, a Session already fixing something isn't interrupted, and a busy one isn't either.
      if (!owner?.live || this.recovery.activeFor(owner.live.id).length || this.recovery.activeCount(origin(item)) >= MAX_AUTO) continue;
      if (owner.live.phase && !showsCards(owner.live.phase)) continue;
      await refresh(item, 15_000);
      if (AUTO_CODES[item.mergeBlocker ?? ''] !== code || item.pr.state !== 'open') continue;
      if (code === 'checks-failing') {
        // Checks that never ran (Actions billing, no runner) are nothing a Session can fix; one that already reported blocked on this head isn't asked again.
        if (blockedSame(item.pr.url, code, item.pr.headSha ?? null)) continue;
        const probe = item.pr.headSha ? await probePr(item.pr.url, item.pr.headSha) : null;
        if (probe?.infra && !probe.codeFailing) continue;
      }
      const message = code === 'foreign-repo' ? "Can't merge: that PR isn't in this Workspace's repo." : friendlyMergeError(item.pr, '');
      this.recovery.begin({ item, workspaceId: origin(item), pr: item.pr, action: 'check', code, message, detail: null, ownRepo });
    }
    // Rows whose card wasn't built keep the one they were raised on.
    for (const row of this.recovery.openAll()) {
      const i = row.item;
      if (i.workspaceId !== workspaceId || items.some((x) => x.pr?.url === row.prUrl)) continue;
      // The PR-ready routine's failed fix went to the Workspace agent, not to you (it asks you itself if it must).
      if (row.action === 'sweep' && row.status === 'needs-you' && !row.askCard) continue;
      const pr = (await prInfo(row.prUrl)) ?? i.pr;
      if (!pr || settled(pr)) continue;
      if (row.code !== 'foreign-repo' && this.prCardElsewhere(workspaceId, row.prUrl)) continue;
      // Raised on another kind of card (a question, a decision) that is gone: a plain PR card stands for it.
      const base: AttentionItem = i.kind === 'pr' ? i : { id: `pr:${row.prUrl}`, workspaceId: i.workspaceId, kind: 'pr', title: `Review ${pr.title}`, summary: row.message, at: row.startedAt, orchestratorId: row.orchestratorId, paneId: null, requestId: row.requestId, pr, options: [], actions: ['open', 'dismiss'] };
      items.push(gateMerge({ ...base, pr, mergeBlocker: row.code === 'foreign-repo' ? OTHER_REPO : null, actions: base.actions.filter((a) => a !== 'merge') }));
    }
    const visible: AttentionItem[] = [];
    const recovering: AttentionItem[] = [];
    const ids = new Set(items.filter((i) => !this.dismissed(i)).map((i) => i.id));
    for (const item of items) {
      let row = item.pr && !settled(item.pr) ? this.recovery.shown(item.pr.url) : null;
      if (row?.status === 'needs-you' && row.askCard && this.asked(row.askCard) === 'answered') {
        this.recovery.resume(row.id);
        row = this.recovery.shown(row.prUrl);
      }
      // A live prompt on the same Session is its own question: never held back, never about the recovery.
      if (!row || item.prompt || item.screenPrompt || item.secret) {
        visible.push(item);
        continue;
      }
      item.recovery = this.recovery.view(row);
      // The Session asked you something instead: that decision card is the one to act on.
      const asked = row.status === 'needs-you' && row.askCard && row.askCard !== item.id && ids.has(row.askCard);
      if ((isActive(row) || asked) && (item.kind === 'pr' || item.id === row.cardId)) {
        item.actions = item.actions.filter((a) => a !== 'merge');
        recovering.push(item);
      } else visible.push(item);
    }
    return { visible, recovering };
  }

  /** Where the decision a Session raised (`ask:<request>`) stands. */
  private asked(card: string): 'open' | 'answered' | 'gone' {
    const r = getRequest(card.replace(/^ask:/, ''));
    if (!r?.chat || r.status === 'cancelled') return 'gone';
    return pendingChat(r) ? 'open' : 'answered';
  }

  /** Another open Workspace lists this PR's card. */
  private prCardElsewhere(workspaceId: string, url: string): boolean {
    for (const [ws, list] of [...this.items, ...this.recoveringItems]) if (ws !== workspaceId && list.some((i) => i.kind === 'pr' && i.pr?.url === url)) return true;
    return false;
  }

  /** PRs merged from a card here: their cards just go, with no "✓ Merged" card left to dismiss. */
  private mergedHere = new Set<string>();

  /** A card by id, from the lists as last built (not retargeted). */
  private find(id: string): AttentionItem | null {
    for (const list of [...this.items.values(), ...this.recoveringItems.values()]) {
      const hit = list.find((i) => i.id === id);
      if (hit) return retarget(hit, this.targetsFor(hit));
    }
    return null;
  }

  /**
   * `GET /attention/pr-status?id=`: a card came into view (or the app came to the front). Its PR is read again when the
   * last read is older than `PR_STATUS_MAX_AGE_MS` (one `gh` call per PR however many apps ask), every card with that
   * PR is updated, and the lists that changed are pushed. Refused for a PR outside the Workspace's repo.
   */
  async prStatus(id: string, maxAgeMs = PR_STATUS_MAX_AGE_MS): Promise<AttentionItem> {
    const item = this.find(id);
    if (!item) throw new OutcomeError(404, 'no such item');
    if (!item.pr) throw new OutcomeError(400, 'this card has no PR');
    const root = this.fleet.state.workspaces.find((w) => w.id === item.workspaceId)?.root ?? null;
    const scope = await workspaceRepos(root);
    if (!prInScope(item.pr.url, scope)) throw new OutcomeError(403, foreignReason(item.pr.url, scope));
    const pr = await prInfo(item.pr.url, maxAgeMs);
    if (pr) await this.applyPr(pr);
    // Cleared because it merged: answer with the merged card, which the apps drop (the push already did).
    return this.find(id) ?? (pr ? gateMerge({ ...item, pr, actions: [...item.actions] }) : item);
  }

  /**
   * Put a fresh read of a PR on every card that carries it, and push the lists that changed. A PR card, a Session's
   * question or a chat card whose PR just merged or closed is cleared into the history once every PR it covers is
   * merged or closed (cleared.ts); one with another open PR gets it on the rebuild this starts. Only a live prompt's card
   * is kept as "✓ Merged" / "Closed" until dismissed.
   */
  /** A PR's recovery row (the PR-ready routine reads it). */
  recoveryFor(url: string): RecoveryRow | null {
    return this.recovery.forPr(url);
  }

  /** Fixes under way in a Workspace (recovery.ts), counted against `MAX_AUTO`. */
  activeRecoveries(workspaceId: string): number {
    return this.recovery.activeCount(workspaceId);
  }

  /** The PR-ready routine's view of who owns a Session PR now (pr-sweep.ts): live (busy while it works), closed, or none. */
  sweepOwner(workspaceId: string, row: SessionPr, pr: AttentionPr): SweepOwner | null {
    let t = this.prOwner(pr, pr.url, row.session.requestId, workspaceId, true);
    if (!t && row.session.orchestratorId) t = follow(row.session.orchestratorId, this.targets(workspaceId));
    if (!t || (!t.live && !t.closedId)) return null;
    const live = t.live;
    const busy = !!live && (this.recovery.activeFor(live.id).length > 0 || (!!live.phase && !showsCards(live.phase)));
    return { live: live ? { id: live.id, name: live.name } : null, closedId: t.closedId, busy };
  }

  /**
   * The PR-ready routine's fixes for one Session: each PR claimed through recovery.ts (`action: 'sweep'`, held), then one
   * message for all of them (`dispatchBatch`). `reopen` brings a closed Session back (the routine's one reopen a tick).
   */
  async sweepFix(
    workspaceId: string,
    items: { pr: AttentionPr; code: Extract<AttentionFailureCode, 'conflicts' | 'checks-failing' | 'behind' | 'changes-requested'>; row: SessionPr; detail?: string }[],
    reopen: boolean,
  ): Promise<RecoveryRow[]> {
    const held: RecoveryRow[] = [];
    const prs = new Map<string, AttentionPr>();
    for (const { pr, code, row, detail } of items) {
      const item: AttentionItem = this.find(`pr:${pr.url}`) ?? {
        id: `pr:${pr.url}`, workspaceId, kind: 'pr', title: `Review ${pr.title}`, summary: '', at: Date.now(), orchestratorId: row.session.orchestratorId, paneId: null, requestId: row.session.requestId, pr, options: [], actions: ['open', 'dismiss'],
      };
      const message =
        code === 'conflicts'
          ? `It conflicts with ${pr.base || 'main'}.`
          : code === 'behind'
            ? `It's behind ${pr.base || 'main'}, and GitHub couldn't update it.`
            : code === 'changes-requested'
              ? 'A review asks for changes (below): address each point, push, and reply on each thread.'
              : 'Its checks are failing.';
      const { row: rec, started } = this.recovery.begin({ item, workspaceId, pr, action: 'sweep', code, message, detail: detail ?? null, ownRepo: true, cardOwner: null, reopen, hold: true });
      if (started && rec.status === 'fixing' && !rec.dispatchedAt) {
        held.push(rec);
        prs.set(pr.url, pr);
      }
    }
    if (!held.length) return [];
    const out = await this.recovery.dispatchBatch(held, prs, reopen);
    this.soon();
    return out;
  }

  /** A PR row action wrote to GitHub: read the PR again now and put it on every card and list that shows it. */
  async prChanged(url: string): Promise<AttentionPr | null> {
    prCache.delete(url);
    const pr = await prInfo(url, 0);
    if (pr) await this.applyPr(pr);
    this.soon();
    return pr;
  }

  private async applyPr(pr: AttentionPr) {
    const merged: AttentionItem[] = [];
    for (const [wsId, list] of this.items) {
      let changed = false;
      const next = list.map((i) => {
        if (i.pr?.url !== pr.url || JSON.stringify({ ...i.pr, readAt: 0 }) === JSON.stringify({ ...pr, readAt: 0 })) return i;
        changed = true;
        const updated = gateMerge({ ...i, pr, actions: [...i.actions] });
        if (settled(pr) && clearsOnMerge(updated)) merged.push(updated);
        else if (settled(pr) && !settled(i.pr)) this.settle(updated);
        return updated;
      });
      if (!changed) continue;
      this.items.set(wsId, next);
      this.publish(wsId, next);
    }
    // A card being recovered: the rebuild re-checks it (recovery.ts) and moves it back, or on.
    let rebuild = [...this.recoveringItems.values()].some((l) => l.some((i) => i.pr?.url === pr.url));
    for (const item of merged) if (!(await this.clearIfSettled(item, pr))) rebuild = true;
    if (rebuild) this.soon();
  }

  /** Keep a card whose PR merged or closed elsewhere, so it can say so and be dismissed (`attention_settled`). */
  private settle(item: AttentionItem) {
    if (!item.pr || this.mergedHere.has(item.pr.url)) return;
    db.prepare(`INSERT OR REPLACE INTO attention_settled (id, workspace_id, json, at) VALUES (?, ?, ?, ?)`).run(item.id, item.workspaceId, JSON.stringify(item), Date.now());
  }

  /**
   * `POST /attention/fix`: "Fix conflicts" / "Fix checks" on a card: a recovery you started (recovery.ts). The PR's live
   * Session is sent the failure; a closed one is reopened (same agent conversation, same worktree) and gets it once its
   * agent is ready. Pressing it again while a Session is on that PR sends nothing. Refused when the PR is
   * merged or closed, outside the Workspace's repo, or the card has no Session.
   */
  async fix(id: string, problem: AttentionFixProblem): Promise<AttentionFixResult> {
    const item = this.find(id);
    if (!item) throw new OutcomeError(404, 'no such item');
    if (!item.pr) throw new OutcomeError(400, 'this card has no PR');
    const root = this.fleet.state.workspaces.find((w) => w.id === item.workspaceId)?.root ?? null;
    const scope = await workspaceRepos(root);
    if (!prInScope(item.pr.url, scope)) throw new OutcomeError(403, foreignReason(item.pr.url, scope));
    const pr = (await prInfo(item.pr.url, PR_STATUS_MAX_AGE_MS)) ?? item.pr;
    if (settled(pr)) throw new OutcomeError(409, `The PR is already ${pr.state}.`);
    const code: AttentionFailureCode = problem === 'conflicts' ? 'conflicts' : 'checks-failing';
    const { row, started, sent } = this.recovery.begin({
      item,
      workspaceId: item.originWorkspaceId ?? item.workspaceId,
      pr,
      action: 'merge',
      code,
      ...(await this.ownership(item, pr)),
      message: problem === 'conflicts' ? `It conflicts with ${pr.base || 'main'}.` : 'Its checks are failing.',
      detail: null,
      retry: true,
      reopen: true,
    });
    const before = row.orchestratorId;
    const out = await sent;
    this.soon();
    if (out.status === 'needs-you') throw new OutcomeError(409, out.reason ?? 'This card has no Session to send it to.');
    return { ok: true, sentTo: out.orchestratorId ?? '', reopened: started && !before && !!out.orchestratorId };
  }

  /**
   * The phone's Dismiss (`POST /attention/pr-dismiss`): a card whose PR is merged or closed, or an informational
   * `report` card (an agent's feedback, which nothing else on the phone could clear), or a `system` card. Any other card is refused, so the
   * LAN can clear finished and informational cards and nothing else; the Mac's Dismiss is `/attention/dismiss`.
   */
  dismissSettled(id: string): boolean {
    const item = this.find(id);
    if (!item) return false;
    if (!settled(item.pr) && item.kind !== 'report' && item.kind !== 'system') throw new OutcomeError(400, 'only a merged or closed PR card, an agent feedback card or a system card can be dismissed here');
    return this.dismiss(id);
  }

  /** A chat card whose PR was just merged from it: acknowledge the answer, or answer the decision with its merge choice. */
  private resolveMerged(item: AttentionItem, pr: AttentionPr) {
    const r = item.chat && item.requestId ? getRequest(item.requestId) : null;
    if (r?.chat && pendingChat(r)) {
      if (r.chat.kind === 'answer') applyDecision(r, 'acknowledge', null);
      else learnDecision(resolveDecision(r, mergeChoice(r.chat.choices)));
      saveRequest(r);
      this.emit({ type: 'request', request: r });
      const ref = `${pr.repo ?? ''}#${pr.number ?? ''}`;
      this.agents.get(r.workspaceId).report(`The user merged ${ref} (${pr.url}) from the Needs-you card "${r.chat.question}". That card is resolved.`);
    }
    this.soon();
  }

  /**
   * Your call on a delivered plan/ops/answer card (`POST /attention/outcome`): recorded on its request, passed to the
   * Session when it has something to do (request changes, retry), and told to the Workspace agent. Approve / Done /
   * Got it make the Session closable (`autoCloseReason`), which the next rebuild does.
   */
  async decide(id: string, kind: OutcomeDecisionKind, note: string | null): Promise<{ decision: OutcomeDecisionKind; sentTo: string | null }> {
    // An idea card's Approve / Request changes / Retry goes to the idea pipeline (its errors carry a status too).
    if (id.startsWith('idea:') && ideaCards.decide) {
      try {
        const out = await ideaCards.decide(id, kind, note);
        return { decision: kind, sentTo: out.sentTo };
      } catch (err) {
        const status = (err as { status?: number }).status;
        throw typeof status === 'number' ? new OutcomeError(status, (err as Error).message) : err;
      }
    }
    const requestId = id.startsWith('outcome:') ? id.slice('outcome:'.length) : '';
    const r = requestId ? getRequest(requestId) : null;
    if (!r || !r.delivery) throw new OutcomeError(404, 'no such delivered outcome');
    const d = r.delivery;
    const card = this.find(id);
    const decision = applyDecision(r, kind, note);
    saveRequest(r);
    const building = kind === 'approve' && isPlanStep(r);
    if (d.outcome === 'plan') setPlanStatus(r.id, kind === 'approve' ? 'approved' : 'draft');
    // The plan-first Session builds it itself: the plan is being carried out now.
    if (building) setPlanStatus(r.id, 'dispatched');
    // An approval (or a "not now") of a step is logged: who, when and the exact command, in the ledger (the request's
    // decision) and in the card's Cleared history.
    if ((kind === 'approve-step' || kind === 'not-now') && card) {
      const entry = clearedEntry(card, kind === 'approve-step' ? 'approved' : 'declined', [], decision.at, undefined, d.command ?? '');
      saveCleared(entry);
    }
    // An answer from the Workspace agent's own chat: nothing to pass on, and the agent needn't hear "the user read it".
    if (r.chat) {
      this.emit({ type: 'request', request: r });
      this.soon();
      return { decision: decision.kind, sentTo: null };
    }
    const oid = d.orchestratorId ?? r.sessions.at(-1)?.orchestratorId ?? null;
    const o = oid ? this.fleet.orchestrators().find((x) => x.id === oid) : undefined;
    const prompt = decisionPrompt(d, decision, building);
    let sentTo: string | null = null;
    if (prompt && o) {
      await sendToSession(o, prompt, null);
      sentTo = o.id;
    }
    const name = o?.name ?? r.sessions.find((x) => x.orchestratorId === oid)?.label ?? r.text;
    const agent = this.agents.get(r.workspaceId);
    if (kind === 'approve-step' && !o) {
      // The asking Session is closed: the Workspace agent gets the tagged approval as a turn of its own (`send`, not a
      // background report), with the exact command, so it can act on it. Nothing runs here.
      agent.send(approvalMessage(d, decision, false));
    } else {
      agent.report(decisionReport(name, oid, r.id, d, decision, !!o, building));
    }
    this.emit({ type: 'request', request: r });
    this.soon();
    return { decision: decision.kind, sentTo };
  }

  /**
   * Every PR linked to a Project or Session: its ledger request, its reported plan, or a PR its transcript opened or
   * mentions — and only those in its Workspace's own repo (`scope.ts`). A transcript or plan can name any PR (a tab
   * relaying another Workspace's Sessions), so every source is filtered, and a repo with no GitHub remote has none.
   */
  private async prUrls(o: Orchestrator): Promise<string[]> {
    const root = this.fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null;
    const scope = await workspaceRepos(root);
    return (await this.linkedPrUrls(o)).filter((u) => prInScope(u, scope));
  }

  /**
   * The Pull requests list: every PR the Workspace's Sessions raised, open or merged, from the ledger (closed Sessions
   * too), each live Session's plan and transcript, and its Workers' transcripts. In scope of the Workspace's repo only.
   * State comes from `prInfo`'s cache (open ≤ 90 s, settled ≤ 10 min for this list only), read at most six at a time.
   * Ownership sources only: from a transcript, just the harness's own "Opened PR" records (`openedPrUrls`). A PR link a
   * Session only prints (one it reviews or merges) never puts that PR under its name.
   */
  async workspacePrs(workspaceId: string): Promise<WorkspacePrs> {
    const ws = this.fleet.state.workspaces.find((w) => w.id === workspaceId);
    const found = await this.prSources(workspaceId);
    const scope = await workspaceRepos(ws?.root ?? null);
    const urls = [...found.keys()].filter((u) => prInScope(u, scope)).sort((a, b) => found.get(b)!.at - found.get(a)!.at).slice(0, MAX_SESSION_PRS);
    const read = await pool(urls, 6, async (u) => {
      const pr = await prInfo(u, PR_TTL_MS, SETTLED_PR_TTL_MS);
      return pr ? toSessionPr(pr, found.get(u)!, prMergedAtOf(u)) : null;
    });
    const sessionPrs = read.filter((p): p is SessionPr => !!p);
    // The rest of the repo from the repo reads' cache (repo-prs.ts), never waiting on a cold `gh pr list`: every other open
    // PR, then the ones merged or closed in the last 14 days. Matched against every PR a Session raised here, not only the
    // capped list, so none shows up twice; a repo PR whose head branch is a Session's joins the Session PRs, tagged.
    const own = [...found.keys()].map((u) => ({ url: u, number: Number(u.match(/\/pull\/(\d+)/)?.[1]) || null, repo: prRepo(u) }));
    const cached = await cachedWorkspaceRepoPrs(ws?.root ?? null);
    const branches = sessionsByBranch(agentSessionRows(workspaceId, ws?.orchestrators ?? [], []));
    // `scope`: a renamed repo's names, so a PR raised under the old one is never listed twice.
    const groups = repoGroups([...sessionPrs, ...own], cached.open, cached.recent, branches, Date.now(), scope);
    const prs = orderPrs([...sessionPrs, ...groups.owned], MAX_SESSION_PRS + groups.owned.length);
    // Each row's in-place buttons (pr-ctas.ts): its state, what is under way for it, and your pins and hides.
    const prefs = allCtaPrefs();
    const now = Date.now();
    const withCtas = <T extends SessionPr | RepoPr>(p: T): T => ({
      ...p,
      ctas: prCtas(p, this.ctaFacts(p, prefs, now)),
      sweep: settled(p as unknown as AttentionPr) ? null : sweepLine(this.recovery.forPr(p.url), getMemory(p.url), now),
    });
    const rows = prs.map(withCtas);
    this.lastPrs.set(workspaceId, rows);
    return { workspaceId, prs: rows, repoPrs: groups.repoPrs.map(withCtas), repoPrsPending: cached.pending };
  }

  /** What a PR row's buttons depend on beyond the PR itself (pr-ctas.ts `CtaFacts`). */
  ctaFacts(p: { url: string; headSha?: string | null; reviewDecision?: string | null }, prefs: Map<string, PrCtaPrefs> | null, now = Date.now()): CtaFacts {
    const row = this.recovery.forPr(p.url);
    return {
      now,
      fixing: !!row && isActive(row),
      rerunDone: rerunDone(p.url, p.headSha),
      reviewing: isReviewing(p.url, now),
      reviewed: p.reviewDecision === 'APPROVED' || p.reviewDecision === 'CHANGES_REQUESTED',
      prefs: prefs ? prefsFor(prefs, p.url) : null,
    };
  }

  /**
   * The PRs section's refresh button: the repo's PR lists and every listed open PR read again from GitHub now (past the
   * caches), then the list as `workspacePrs` builds it. Callers rate-limit it (pr-actions.ts).
   */
  async refreshPrs(workspaceId: string): Promise<WorkspacePrs> {
    const ws = this.fleet.state.workspaces.find((w) => w.id === workspaceId);
    await forceWorkspaceRepoPrs(ws?.root ?? null);
    const open = (this.lastPrs.get(workspaceId) ?? []).filter((p) => !settled(p as unknown as AttentionPr)).map((p) => p.url);
    await pool(open, 6, (u) => prInfo(u, 0));
    for (const u of open) {
      const pr = cachedPr(u);
      if (pr) await this.applyPr(pr);
    }
    return this.workspacePrs(workspaceId);
  }

  /**
   * Merge a PR from its row in the Pull requests list (`pr-actions.ts`): you clicked Merge and confirmed it. The PR is
   * read again now and refused unless `mergeBlocker` allows it and its head is still `expectedHeadSha` (when given), so a
   * confirm never merges something other than what it showed. Then the same as a card's Merge: every card that carried it
   * clears, and the Workspace agent is told.
   */
  async mergeListPr(workspaceId: string, url: string, expectedHeadSha: string | null): Promise<{ message: string; pr: AttentionPr | null }> {
    const pr = await prInfo(url, 0);
    if (!pr) throw new OutcomeError(502, friendlyMergeError(null, ''));
    await this.applyPr(pr);
    const ref = `#${pr.number ?? ''}`;
    if (pr.state === 'merged') return { message: `${ref} is already merged.`, pr };
    const blocker = mergeBlocker(pr);
    if (blocker) throw new OutcomeError(409, friendlyMergeError(pr, ''));
    if (expectedHeadSha && pr.headSha && expectedHeadSha !== pr.headSha) throw new OutcomeError(409, `${ref} has new commits since you looked. Look at it again before merging.`);
    const method = process.env.SHEPHRD_MERGE_METHOD ?? 'squash';
    try {
      await run('gh', ['pr', 'merge', url, `--${method}`], { timeout: 60_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
    } catch (err) {
      const e = err as Error & { stderr?: string };
      const raw = `${e.stderr || ''}\n${e.message}`.trim();
      const fresh = await prInfo(url, 0);
      if (fresh) await this.applyPr(fresh);
      if (fresh?.state === 'merged') return { message: `${ref} is already merged.`, pr: fresh };
      throw new OutcomeError(409, friendlyMergeError(fresh, raw));
    }
    this.mergedHere.add(url);
    prCache.delete(url);
    const merged: AttentionPr = { ...pr, state: 'merged' };
    await this.applyPr(merged);
    this.agents.get(workspaceId).report(`The user merged ${pr.repo ?? ''}${ref} (${url}) from the Pull requests list.`);
    this.soon();
    return { message: `Merged ${ref} into ${pr.base || 'main'}.`, pr: merged };
  }

  /**
   * A row's Fix conflicts / Fix checks / Address review: the PR's Session is asked to fix it, through recovery.ts like a
   * card's Fix (one claim per PR; a closed Session is reopened, since you asked). The card it stands on is the PR's own
   * card when there is one, else a plain PR card for it.
   */
  async fixListPr(workspaceId: string, url: string, code: Extract<AttentionFailureCode, 'conflicts' | 'checks-failing' | 'changes-requested'>): Promise<{ message: string; pr: AttentionPr | null; sentTo: string | null }> {
    const pr = await prInfo(url, 15_000);
    if (!pr) throw new OutcomeError(502, "Couldn't read the PR from GitHub.");
    if (settled(pr)) throw new OutcomeError(409, `The PR is already ${pr.state}.`);
    const item: AttentionItem = this.find(`pr:${url}`) ?? {
      id: `pr:${url}`, workspaceId, kind: 'pr', title: `Review ${pr.title}`, summary: '', at: Date.now(), orchestratorId: null, paneId: null, requestId: null, pr, options: [], actions: ['open', 'dismiss'],
    };
    const ref = `#${pr.number ?? ''}`;
    const message = code === 'conflicts' ? `It conflicts with ${pr.base || 'main'}.` : code === 'checks-failing' ? 'Its checks are failing.' : 'A review requested changes.';
    const { row, started, sent } = this.recovery.begin({
      item, workspaceId, pr, action: 'merge', code, ...(await this.ownership(item, pr)), message, detail: null, retry: true, reopen: true,
    });
    const before = row.orchestratorId;
    const out = await sent;
    this.soon();
    if (out.status === 'needs-you') throw new OutcomeError(409, out.reason ?? `${ref} has no Session here to send it to.`);
    const reopened = started && !before && !!out.orchestratorId;
    const who = out.sessionName ?? out.orchestratorId ?? 'its Session';
    const what = code === 'conflicts' ? 'resolve the conflicts' : code === 'checks-failing' ? 'fix the checks' : 'address the review';
    return { message: `${reopened ? 'Reopened' : 'Asked'} ${who} to ${what} on ${ref}.`, pr, sentTo: out.orchestratorId };
  }

  /** The Pull requests list's last answer per Workspace: the Session history joins its PR chips to it (no `gh` call). */
  private lastPrs = new Map<string, SessionPr[]>();

  /** The Session PRs the last list put under a Session's tab, as URLs. */
  sessionPrUrls(workspaceId: string, orchestratorId: string): string[] {
    return (this.lastPrs.get(workspaceId) ?? []).flatMap((p) => (p.session.orchestratorId === orchestratorId ? [p.url] : []));
  }

  /** A PR's state from the last list, `prInfo`'s cache or the repo reads, never calling `gh` (the history's PR chips). */
  lookupPr(workspaceId: string, url: string): { state: AttentionPr['state']; checks: AttentionPr['checks']; title: string } | undefined {
    const listed = this.lastPrs.get(workspaceId)?.find((p) => p.url === url);
    if (listed) return { state: listed.state, checks: listed.checks, title: listed.title };
    const read = cachedPr(url);
    if (read) return { state: read.state, checks: read.checks, title: read.title };
    const repo = cachedRepoPr(url);
    return repo ? { state: repo.state, checks: repo.checks, title: repo.title } : undefined;
  }

  /**
   * The Session that owns a PR, for the PR viewer (workspace-agent/pr-review.ts): who raised it by the Pull requests
   * list's own sources (`prSources`: the "Opened PR" record, then a live Session over a closed one), followed through
   * closes and reopens to its live tab or its closed record. With no source, the live Session on the PR's `head` branch,
   * then the newest closed one on it (`head` is null for a fork's PR, whose branch name says nothing). Null when no
   * Session raised it.
   */
  async prSession(workspaceId: string, url: string, head: string | null): Promise<PrSessionLink | null> {
    const found = await this.prSources(workspaceId);
    const lower = url.toLowerCase();
    const src = found.get(url) ?? [...found].find(([u]) => u.toLowerCase() === lower)?.[1];
    const targets = this.targets(workspaceId);
    const link = (hit: { live: Orchestrator | null; closedId: string | null }, name: string, requestId: string | null): PrSessionLink | null => {
      if (hit.live) return { orchestratorId: hit.live.id, name: hit.live.name, requestId: hit.live.session?.requestId ?? requestId, live: true, closedId: null };
      if (hit.closedId) return { orchestratorId: null, name: getClosed(hit.closedId)?.name ?? name, requestId, live: false, closedId: hit.closedId };
      return null;
    };
    if (src) {
      if (src.orchestratorId) {
        const hit = link(follow(src.orchestratorId, targets), src.name, src.requestId);
        if (hit) return hit;
      }
      const req = src.requestId ? getRequest(src.requestId) : null;
      for (const s of [...(req?.sessions ?? [])].reverse()) {
        const hit = link(follow(s.orchestratorId, targets), s.label || src.name, src.requestId);
        if (hit) return hit;
      }
    }
    if (head) {
      const live = targets.orchestrators.find((o) => o.level === 'project' && o.session?.branch === head);
      if (live) return link({ live, closedId: null }, live.name, null);
      const closed = listClosed(workspaceId, 125).find((c) => c.branch === head);
      if (closed) return link(follow(closed.orchestratorId, targets), closed.name, closed.requestId ?? null);
    }
    return null;
  }

  /** Who raised each PR of a Workspace, by URL (unscoped): the sources `workspacePrs` lists and `prSession` routes by. */
  private async prSources(workspaceId: string): Promise<Map<string, PrSource>> {
    const ws = this.fleet.state.workspaces.find((w) => w.id === workspaceId);
    const found = new Map<string, PrSource>();
    const add = (url: string, src: PrSource) => found.set(url, betterSource(found.get(url), src));
    const live = new Map((ws?.orchestrators ?? []).filter((o) => o.level === 'project').map((o) => [o.id, o]));
    const byRequest = new Map([...live.values()].flatMap((o) => (o.session?.requestId ? [[o.session.requestId, o] as const] : [])));
    for (const r of listRequests(workspaceId, 200)) {
      const sess = r.sessions[0];
      const o = byRequest.get(r.id) ?? (sess ? live.get(sess.orchestratorId) : undefined);
      for (const p of r.prs) add(p.url, { orchestratorId: o?.id ?? null, name: o?.name ?? sess?.label ?? r.text, requestId: r.id, worker: null, at: r.updatedAt });
    }
    await Promise.all(
      [...live.values()].map(async (o) => {
        const base = { orchestratorId: o.id, name: o.name, requestId: o.session?.requestId ?? null, at: o.lastActivityAt || o.plan?.updatedAt || 0 };
        // Not `linkedPrUrls`: it also counts every PR link in the Session's text, right for a card and wrong for "who raised it".
        const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
        for (const p of req?.prs ?? []) add(p.url, { ...base, requestId: base.requestId ?? req!.id, worker: null });
        for (const p of o.plan?.pullRequests ?? []) if (p.url) add(p.url, { ...base, worker: null });
        const lead = await this.fleet.content(o.leadPaneId).catch(() => null);
        if (lead?.mode === 'transcript') for (const u of openedPrUrls(lead.messages)) add(u, { ...base, worker: null, opened: true });
        for (const w of o.spawned) {
          const content = await this.fleet.content(w.paneId).catch(() => null);
          if (content?.mode !== 'transcript') continue;
          for (const u of openedPrUrls(content.messages)) add(u, { ...base, worker: w.topic || w.kind, opened: true });
        }
      }),
    );
    return found;
  }

  /** PR URLs only this Session raised: its own plan and the "Opened PR" records of its lead and Workers (not the shared request, not text). */
  private async ownedPrUrls(o: Orchestrator): Promise<Set<string>> {
    const urls = new Set<string>();
    for (const p of o.plan?.pullRequests ?? []) if (p.url) urls.add(p.url);
    for (const paneId of [o.leadPaneId, ...o.spawned.map((w) => w.paneId)]) {
      const content = await this.fleet.content(paneId).catch(() => null);
      if (content?.mode === 'transcript') for (const u of openedPrUrls(content.messages)) urls.add(u);
    }
    return urls;
  }

  /** Every PR URL a Project or Session mentions, from any source, before scoping. */
  private async linkedPrUrls(o: Orchestrator): Promise<string[]> {
    const urls: string[] = [];
    const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
    for (const p of req?.prs ?? []) urls.push(p.url);
    for (const p of o.plan?.pullRequests ?? []) if (p.url) urls.push(p.url);
    const content = await this.fleet.content(o.leadPaneId).catch(() => null);
    if (content?.mode === 'transcript') {
      for (const m of content.messages) if (m.prUrl) urls.push(m.prUrl);
      // A PR an agent only mentions in its text (a fleet run's task PR, a link in a summary) counts too.
      for (const m of content.messages.slice(-40)) {
        if (m.role !== 'assistant' && m.role !== 'system') continue;
        for (const u of m.text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g) ?? []) urls.push(u);
      }
    }
    return [...new Set(urls)];
  }

  /**
   * The Needs-you card for a menu on a pane herdr never flags `blocked`: Devin's hook reports no status (a trust
   * or permission menu sits while the pane says "working"), Codex holds its hook review "idle". `menuOnly`
   * keeps only a real startup menu — a numbered one or a confirm/esc footer — so an idle composer is never a
   * card. Lead pane first, then its Workers; one card per Orchestrator.
   */
  private async menuCard(workspaceId: string, wsName: string, o: Orchestrator): Promise<AttentionItem | null> {
    const lead = o.agents[0];
    for (const paneId of [lead?.paneId, ...o.spawned.map((w) => w.paneId)]) {
      if (!paneId) continue;
      const who = paneId === lead?.paneId ? o.name : `A Worker of ${o.name}`;
      const sp = await stuckPrompts.observe(paneId, `${who} · ${wsName}`, { menuOnly: true }).catch(() => null);
      if (!sp) continue;
      this.stuckNow.add(paneId);
      return {
        id: `blocked:${paneId}:${sp.id}`,
        workspaceId,
        kind: 'blocked',
        title: sp.question ? `${who}: ${sp.question}` : `${who} is stuck on its terminal`,
        summary: sp.detail ?? '',
        at: sp.at,
        orchestratorId: o.id,
        paneId,
        requestId: o.session?.requestId ?? null,
        pr: await this.prFor(o),
        options: sp.options,
        actions: ['answer', 'open'],
        screenPrompt: sp,
      };
    }
    return null;
  }

  /** The open PR behind a Project or Session, if any: its ledger request, its reported plan, or a PR its transcript opened. */
  private async prFor(o: Orchestrator): Promise<AttentionPr | null> {
    for (const url of (await this.prUrls(o)).reverse()) {
      const pr = await prInfo(url);
      if (pr && (pr.state === 'open' || pr.state === 'draft')) return pr;
    }
    return null;
  }

  /** What a blocked agent's card needs to explain it: its request and its last few turns. */
  private async contextFor(o: Orchestrator, pane: string, question: string): Promise<string> {
    const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
    const content = await this.fleet.content(pane).catch(() => null);
    const recent =
      content?.mode === 'transcript'
        ? content.messages.slice(-8).map((m) => `${m.role}: ${m.text.slice(0, 600)}${m.tools?.length ? ` [${m.tools.map((t) => t.hint || t.name).join('; ').slice(0, 200)}]` : ''}`).join('\n')
        : (content?.mode === 'terminal' ? content.text.slice(-1500) : '');
    return `Agent: ${o.name}${o.session ? ` (branch ${o.session.branch})` : ''}\n${req ? `Request: ${req.text}\n` : ''}Question it is asking: ${question}\n\nRecent conversation:\n${recent}`;
  }

  /**
   * The chat cards of one Workspace (chat-cards.ts): one card per answer, then decisions. A card written by a herdr
   * Workspace agent (a tab, not the headless one) belongs to that tab. The message each links back to is looked up
   * once the transcript has it, and saved on its request.
   */
  private async chatCards(workspaceId: string, orchestrators: readonly Orchestrator[]): Promise<AttentionItem[]> {
    const pending = listChatRequests(workspaceId).filter(pendingChat);
    for (const r of pending) await this.anchor(r);
    const owner = (r: RequestRecord) => {
      const pane = r.chat!.anchor.paneId;
      const o = pane.startsWith('agent:') ? undefined : orchestrators.find((x) => x.leadPaneId === pane);
      // Its tab is gone: keep the tab it was asked in, which card-targets.ts follows (reopened) or points at its transcript.
      return { orchestratorId: o?.id ?? r.chat!.anchor.orchestratorId ?? null, paneId: o?.leadPaneId ?? null };
    };
    const out = pending
      .filter((r) => r.chat?.kind === 'answer')
      .sort((a, b) => (b.chat!.anchor.at ?? b.createdAt) - (a.chat!.anchor.at ?? a.createdAt))
      .map((r) => answerItem(r, workspaceId, owner(r)));
    for (const r of pending) if (r.chat?.kind === 'decision') out.push(decisionItem(r, workspaceId, owner(r)));
    return out;
  }

  /**
   * A card's QA media: what its Session reported (`RequestRecord.media`, the delivery's), the images in its delivered
   * artifact, and the images and videos in its PR's body. A PR image that is a path in the repo is taken from the
   * Session's worktree when it is there (a private repo's raw URL wouldn't load), else from the copy fetched from GitHub
   * with the user's login (`githubCardImage`, github-media.ts), else the raw.githubusercontent URL as it is.
   * Every local image goes through the chat images' store (`persistCardMedia` / `cardPrMedia`, chat-media.ts): stored
   * on first sight, so the card keeps it after the Session's worktree or scratchpad is gone, like the chat does.
   */
  private mediaFor(item: AttentionItem, orchestrators: readonly Orchestrator[]): AttentionMedia[] {
    const req = item.requestId ? getRequest(item.requestId) : null;
    const artifactId = item.delivery?.artifactId ?? req?.delivery?.artifactId ?? null;
    const a = artifactId ? getArtifact(artifactId) : null;
    const o = item.orchestratorId ? orchestrators.find((x) => x.id === item.orchestratorId) : undefined;
    const worktree = o?.session?.path ?? null;
    const fromPr = item.pr ? prMedia(item.pr.url).map((m) => githubCardImage(cardPrMedia(m, worktree))) : [];
    const found = mergeMedia([req?.media, item.delivery?.media ?? req?.delivery?.media, a ? artifactMedia(a, artifactDir(a)) : null, fromPr]);
    // A GitHub `url` on reported media gets the same fetch-into-the-store pass the PR body's images get in readPr;
    // the cards rebuild when one lands (`githubMediaEvents` → `soon`), then `githubCardImage` serves the copy.
    void cardGithubCache.fn(found);
    // A kept card (✓ Merged, its Session gone) may have nothing to read again: what it carried is stored the same way.
    return mergeMedia([persistCardMedia(found.length ? found : (item.media ?? [])).map(githubCardImage)]);
  }

  /** Fill in the message a chat card links back to, when the transcript has it. */
  private async anchor(r: RequestRecord) {
    const a = r.chat?.anchor;
    if (!a || a.messageId || !this.chatMessages || Date.now() - a.at > 30 * 60_000) return;
    const messages = await this.chatMessages(a.paneId).catch(() => []);
    const id = anchorMessage(messages, a.at);
    if (!id) return;
    a.messageId = id;
    saveRequest(r);
  }

  /**
   * Cards whose dismissal keys on their state, not their text (a feedback card: its verdict, so the fix's progress
   * line doesn't bring it back), set as each is built. `legacy`: the text fingerprint a dismissal made before this.
   */
  private stableKeys = new Map<string, { key: string; legacy: string }>();

  private fingerprint(i: AttentionItem): string {
    const stable = this.stableKeys.get(i.id);
    if (stable) return stable.key;
    // A chat card keys on its text, not its PR: a dismissed decision doesn't come back because a check finished.
    return i.pr && !i.chat ? `${i.pr.state}:${i.pr.checks}:${i.pr.additions}:${i.pr.deletions}` : `${i.summary.length}:${i.summary.slice(0, 60)}`;
  }

  private dismissed(i: AttentionItem): boolean {
    const row = db.prepare(`SELECT fingerprint FROM attention_dismissed WHERE id = ?`).get(i.id) as { fingerprint: string } | undefined;
    const now = this.fingerprint(i);
    // NoMac's card: dismissed until it gets worse (a higher severity), so it never comes back for a number that moved.
    if (row && now.startsWith('nomac|')) return row.fingerprint.startsWith('nomac|') && Number(row.fingerprint.slice(6)) >= Number(now.slice(6));
    return !!row && (row.fingerprint === now || row.fingerprint === this.stableKeys.get(i.id)?.legacy);
  }

  /** Panes with a screen-prompt card (prompts/stuck.ts) in this rebuild and the last one. */
  private stuckNow = new Set<string>();
  private stuckShown = new Set<string>();

  private async rebuild() {
    let phasesChanged = false;
    this.stuckNow = new Set();
    for (const ws of this.fleet.state.workspaces) {
      // One Workspace failing (a gh hiccup, a bad row) must not leave every other Workspace's cards stale.
      try {
        if (await this.rebuildWorkspace(ws)) phasesChanged = true;
      } catch (err) {
        console.error(`[attention] rebuild ${ws.id} failed:`, (err as Error).message);
      }
    }
    try {
      await this.rebuildSupervisor();
    } catch (err) {
      console.error('[attention] rebuild supervisor failed:', (err as Error).message);
    }
    if (this.fleet.state.workspaces.length) await this.recovery.sweep(new Set(this.fleet.state.workspaces.map((w) => w.id)));
    // A pane no longer stuck (answered, moved on, closed): its prompt goes, so its id can't be answered any more.
    for (const p of this.stuckShown) if (!this.stuckNow.has(p)) stuckPrompts.forget(p);
    this.stuckShown = this.stuckNow;
    if (phasesChanged) this.fleet.publishStateSoon();
  }

  /** When each Workspace's requests were last settled: the rebuild runs on every fleet change, this at most once a minute. */
  private settledAt = new Map<string, number>();
  /**
   * Bring a Workspace's unfinished `pr` requests in line with the facts (request-settle.ts): one whose Sessions are all
   * closed is `review` while a PR is open and `done` once they are merged or closed, and a PR the ledger never saw is
   * found by the closed Session's branch.
   */
  private async settleLedger(ws: Fleet['state']['workspaces'][number]) {
    if (Date.now() - (this.settledAt.get(ws.id) ?? 0) < SETTLE_EVERY_MS) return;
    this.settledAt.set(ws.id, Date.now());
    const scope = await workspaceRepos(ws.root);
    const changed = await settleRequests(listRequests(ws.id, 200), ws.root ?? null, {
      live: new Set(ws.orchestrators.map((o) => o.id)),
      prState: async (url) => (await prInfo(url))?.state ?? null,
      inScope: (url) => prInScope(url, scope),
    });
    for (const r of changed) console.log(`[attention] request ${r.id} settled: ${r.status}, ${r.prs.length} PR(s)`);
  }

  /**
   * The Supervisor's cards (`ask_decision` / `answer_question` from supervisor/tools-cards.ts): the pseudo-workspace
   * `supervisor`, which is in no `fleet.state.workspaces`. Only its chat cards (chat-ask.ts, panes `agent:supervisor`):
   * no Sessions, repo, PRs, recovery or snoozing. A pick returns to the Supervisor as a chat message (supervisor/routes.ts).
   */
  private async rebuildSupervisor() {
    const chat = await this.chatCards(SUPERVISOR_ID, []);
    for (const item of chat) this.cardText.apply(item, { generate: false });
    const order = { approval: 0, answer: 4 } as const;
    const listed = chat
      .filter((i) => !this.dismissed(i))
      .sort((a, b) => (order[a.kind as keyof typeof order] ?? 5) - (order[b.kind as keyof typeof order] ?? 5) || b.at - a.at);
    // Nothing to say about an empty feed that was always empty: no `attention` event for it on every server start.
    if (!listed.length && !this.items.get(SUPERVISOR_ID)?.length) return;
    this.items.set(SUPERVISOR_ID, listed);
    this.publish(SUPERVISOR_ID, listed);
  }

  /** One Workspace's cards. Returns whether any of its Projects changed phase. */
  private async rebuildWorkspace(ws: Fleet['state']['workspaces'][number]): Promise<boolean> {
    let phasesChanged = false;
    // Requests first, so the cards below are built from a ledger that matches the facts (request-settle.ts).
    await this.settleLedger(ws).catch((err: Error) => console.error(`[attention] settle requests ${ws.id} failed:`, err.message));
    const targets = this.targets(ws.id);
    {
      let items: AttentionItem[] = [];
      // Phase first: it decides which of a Project's cards belong here at all.
      const phase = new Map<string, ReturnType<typeof phaseOf>>();
      for (const o of ws.orchestrators) {
        if (o.level !== 'project') continue;
        // A delivered plan/ops/answer waiting on your call is ready for review like an open PR.
        const req = o.session?.requestId ? getRequest(o.session.requestId) : null;
        this.openPr.set(o.id, !!(await this.prFor(o)) || awaitingUser(req));
        const p = phaseOf(o, this.openPr.get(o.id)!);
        if (o.phase !== p) phasesChanged = true;
        o.phase = p;
        phase.set(o.id, p);
        if (p === 'idle' || p === 'ready-for-review') void this.autoClose(o);
      }
      const shows = (orchestratorId: string | null) => !orchestratorId || !phase.has(orchestratorId) || showsCards(phase.get(orchestratorId)!);

      const agent = this.agents.state(ws.id);
      if (agent.approval) {
        items.push({
          id: `approval:${agent.approval.id}`,
          workspaceId: ws.id,
          kind: 'approval',
          title: agent.approval.question,
          summary: agent.approval.detail ?? '',
          at: agent.lastActivityAt,
          orchestratorId: null,
          paneId: null,
          requestId: null,
          pr: null,
          options: agent.approval.options,
          actions: ['answer'],
        });
      }

      // An agent asked for an API key (`request_secret`, secrets/requests.ts): a paste field, whatever its phase.
      for (const s of secretRequests.forWorkspace(ws.id)) items.push(secretCard(s));

      for (const o of ws.orchestrators) {
        const lead = o.agents[0];
        // A cloud Session whose tab dropped its connection still gets its cards: screens are read in its box
        // (cloud/box-terminal.ts), never off the tab, which shows this Mac's shell then. The connection itself never
        // gets a card (cloud/link-card.ts).
        const stale = screenIsStale(o);
        if (!o.needsYou) {
          // `needsYou` only sees herdr's `blocked`: a pane can hold a prompt without it (Devin's hook reports no
          // status at all — its trust and permission menus sit while the pane says "working"; Codex's hook
          // review says "idle"). Watch those screens too, `menuOnly` so only a real menu ever becomes a card.
          const menu = await this.menuCard(ws.id, ws.name, o);
          if (menu) items.push(menu);
          continue;
        }
        // A prompt the plugin's hooks captured (prompts/pending.ts): its own card, answered without touching the screen.
        const card = promptCard(ws.id, o);
        if (card) {
          items.push(card);
          continue;
        }
        const blockedPane = lead?.status === 'blocked' ? lead.paneId : (o.spawned.find((w) => w.status === 'blocked')?.paneId ?? null);
        if (!blockedPane) {
          // needsYou without a blocked pane (a blocked in-process planner): a screen menu can still be the answer.
          const menu = await this.menuCard(ws.id, ws.name, o);
          if (menu) items.push(menu);
          continue;
        }
        const who = blockedPane === lead?.paneId ? o.name : `A Worker of ${o.name}`;
        // The prompt read off its screen (prompts/screen.ts): a menu or y/n question with its options as buttons, else
        // the screen's last lines and a reply box. No model call: the same screen always gives the same card.
        const sp = await stuckPrompts.observe(blockedPane, `${who} · ${ws.name}`).catch(() => null);
        // Its box couldn't be read and its tab is down: nothing on that tab is the agent's, so no card, as before.
        if (!sp && stale) continue;
        if (sp) {
          this.stuckNow.add(blockedPane);
          items.push({
            id: `blocked:${blockedPane}:${sp.id}`,
            workspaceId: ws.id,
            kind: 'blocked',
            title: sp.question ? `${who}: ${sp.question}` : `${who} is stuck on its terminal`,
            summary: sp.detail ?? (sp.kind === 'unknown' ? 'It is waiting on something Shephrd can\'t read as a choice. Its screen is below; type a reply or open it.' : ''),
            at: sp.at,
            orchestratorId: o.id,
            paneId: blockedPane,
            requestId: o.session?.requestId ?? null,
            pr: await this.prFor(o),
            options: sp.options,
            actions: ['answer', 'open'],
            screenPrompt: sp,
          });
          continue;
        }
        const question = 'waiting on you';
        const fallback = summarise((await this.fleet.lastMessage(blockedPane).catch(() => null)) ?? '', 300);
        const written = situation('blocked', `${blockedPane}|${question}`, await this.contextFor(o, blockedPane, question), () => this.soon());
        items.push({
          id: `blocked:${blockedPane}`,
          workspaceId: ws.id,
          kind: 'blocked',
          title: `${who} is waiting on you`,
          summary: written ?? fallback,
          headline: written,
          at: lead?.lastActivityAt ?? Date.now(),
          orchestratorId: o.id,
          paneId: blockedPane,
          requestId: o.session?.requestId ?? null,
          pr: await this.prFor(o),
          options: [],
          actions: ['open'],
        });
      }

      // PRs: from the ledger and from Projects' reported plans; open ones only.
      const urls = new Map<string, PrClaim>();
      for (const r of listRequests(ws.id, 40)) {
        for (const p of r.prs) urls.set(p.url, { title: r.text, requestId: r.id, orchestratorId: r.sessions.at(-1)?.orchestratorId ?? null, at: r.updatedAt, workspaceId: ws.id });
      }
      for (const o of ws.orchestrators) {
        if (o.level !== 'project') continue;
        const pr = await this.prFor(o);
        if (pr && !urls.has(pr.url)) urls.set(pr.url, { title: pr.title, requestId: o.session?.requestId ?? null, orchestratorId: o.id, at: o.lastActivityAt || Date.now(), workspaceId: ws.id });
        for (const p of o.plan?.pullRequests ?? []) {
          if (p.url && (p.state === 'review' || p.state === 'approved')) urls.set(p.url, urls.get(p.url) ?? { title: p.title, requestId: o.session?.requestId ?? null, orchestratorId: o.id, at: o.plan!.updatedAt, workspaceId: ws.id });
        }
      }
      // Cross-repo: a PR another open Workspace's Sessions claim but can't merge is carded here, in its own repo's
      // Workspace; one claimed here that another open Workspace owns is carded there instead.
      for (const [url, claim] of await this.routedClaims(ws.id)) if (!urls.has(url)) urls.set(url, claim);
      const scope = await workspaceRepos(ws.root);
      for (const [url, src] of urls) {
        // Its session is working or was just handed something: the PR card waits for its next finished turn.
        // Unless it is being recovered: then it is listed as that, whatever its Session is doing.
        const row = this.recovery.forPr(url);
        const origin = src.workspaceId === ws.id ? ws : this.fleet.state.workspaces.find((w) => w.id === src.workspaceId);
        const originPhase = origin === ws ? null : origin?.orchestrators.find((x) => x.id === src.orchestratorId)?.phase;
        if (!row && (originPhase ? !showsCards(originPhase) : !shows(src.orchestratorId))) continue;
        const foreign = !prInScope(url, scope);
        if (foreign && (await this.repoOwner(url))) continue;
        // Already shown on that session's blocked card.
        if (items.some((i) => i.pr?.url === url)) continue;
        const pr = (await prInfo(url)) ?? row?.item.pr ?? null;
        if (!pr || pr.state === 'merged' || pr.state === 'closed') continue;
        const o = src.orchestratorId ? origin?.orchestrators.find((x) => x.id === src.orchestratorId) : undefined;
        const req = src.requestId ? getRequest(src.requestId) : null;
        const prContext = `Pull request: ${pr.repo}#${pr.number} "${pr.title}" by ${pr.author ?? 'unknown'}, ${pr.state}, +${pr.additions ?? '?'} −${pr.deletions ?? '?'}, checks ${pr.checks ?? 'none'}, review ${pr.reviewDecision ?? 'none'}.${req ? `\nRequest: ${req.text}` : ''}${o ? `\n\n${await this.contextFor(o, o.leadPaneId, 'none')}` : ''}`;
        const reply = situation('pr', `pr|${url}|${pr.state}|${pr.checks}|${pr.reviewDecision}`, prContext, () => this.soon());
        items.push({
          id: `pr:${url}`,
          workspaceId: ws.id,
          kind: 'pr',
          title: `Review ${req ? req.text : pr.title}`,
          headline: reply,
          summary: reply ?? `${pr.state === 'draft' ? 'Draft' : 'Open'} · checks ${pr.checks ?? 'none'} · ${pr.reviewDecision ? pr.reviewDecision.toLowerCase().replace(/_/g, ' ') : 'not reviewed yet'}.`,
          at: src.at,
          orchestratorId: o?.id ?? null,
          paneId: o?.leadPaneId ?? null,
          requestId: src.requestId,
          pr,
          options: [],
          actions: pr.state === 'open' ? ['merge', 'open', 'dismiss'] : ['open', 'dismiss'],
          ...(foreign ? { mergeBlocker: OTHER_REPO } : {}),
          ...(src.workspaceId !== ws.id ? { originWorkspaceId: src.workspaceId } : {}),
        });
      }

      // Delivered outcomes (plan / ops / answer): one card per request until you decide on it.
      for (const r of listRequests(ws.id, 40)) {
        const d = r.delivery;
        if (r.chat || !d || !awaitingUser(r) || r.status === 'cancelled') continue;
        const oid = d.orchestratorId ?? r.sessions.at(-1)?.orchestratorId ?? null;
        const o = oid ? ws.orchestrators.find((x) => x.id === oid) : undefined;
        // Its Session closed as done (an ops result, an answer, an approved plan): delivered work never needs you.
        if (!o && oid && closeReady(r) && closedForGood(oid, targets)) continue;
        const name = o?.name ?? r.sessions.find((x) => x.orchestratorId === oid)?.label ?? r.text;
        items.push({
          id: `outcome:${r.id}`,
          workspaceId: ws.id,
          kind: d.outcome,
          title: deliveryTitle(d, name, isPlanStep(r)),
          summary: d.summary,
          at: d.deliveredAt,
          // card-targets.ts follows a reopened Session, or points Open at the closed one's transcript.
          orchestratorId: o?.id ?? oid,
          paneId: o?.leadPaneId ?? null,
          requestId: r.id,
          pr: null,
          options: [],
          actions: [...decisionsFor(d), 'open', 'dismiss'],
          delivery: d,
        });
      }

      // Feedback reports (`submit_feedback`, feedback.ts): informational cards — a Session or Worker stuck, failing
      // repeatedly or hitting something weird. The Workspace agent's triage verdict joins the summary when it is in
      // (which re-shows a card you dismissed before the verdict). Then the card follows its fix (`feedbackProgress`):
      // a line on where the fix is, and it clears itself into the history once the fix's request is done or its PRs
      // merged, or when the verdict says there is nothing to fix.
      const feedbackRequests = listRequests(ws.id, 200);
      for (const f of listFeedback(ws.id)) {
        const verdict = f.status === 'new' ? null : `Triage: ${f.status.replace('triaged-', '')}${f.triageNote ? ` — ${f.triageNote}` : ''}${f.sessionId ? ` (fix: ${f.sessionId})` : ''}`;
        const fix = f.status === 'triaged-valid' ? fixRequestFor(f.sessionId, feedbackRequests) : null;
        const reads = new Map<string, AttentionPr | null>();
        for (const p of fix?.prs ?? []) reads.set(p.url, await prInfo(p.url));
        const progress = feedbackProgress(f, fix, (u) => reads.get(u) ?? null);
        const base = `${f.details.slice(0, 500)}${verdict ? `\n\n${verdict}` : ''}`;
        const card: AttentionItem = {
          id: `feedback:${f.id}`,
          workspaceId: ws.id,
          kind: 'report',
          title: f.title,
          summary: progress.resolve === null && progress.line ? `${base}\n\n${progress.line}` : base,
          at: f.at,
          orchestratorId: f.orchestratorId,
          paneId: f.paneId,
          requestId: null,
          pr: null,
          options: [],
          actions: ['open', 'dismiss'],
        };
        // Dismissed stays dismissed while the verdict is the same: the fix's progress line doesn't bring it back.
        this.stableKeys.set(card.id, { key: `feedback|${f.status}|${f.sessionId ?? ''}`, legacy: `${base.length}:${base.slice(0, 60)}` });
        if (progress.resolve) {
          if (!this.dismissed(card)) this.autoClear(card, progress.resolve, progress.prs);
          continue;
        }
        items.push(card);
      }

      // Worktrees the sweep (worktrees/sweep.ts) left for you: one informational card per repo, on its first Workspace.
      const left = this.fleet.state.workspaces.find((w) => w.root === ws.root) === ws ? worktreeSweep.keptFor(ws.root) : [];
      const leftCard = keptCard(left);
      if (leftCard) {
        items.push({
          id: `worktrees:${ws.root}`,
          workspaceId: ws.id,
          kind: 'system',
          ...leftCard,
          at: worktreeSweep.keptAt(left),
          orchestratorId: null,
          paneId: null,
          requestId: null,
          pr: null,
          options: [],
          actions: ['dismiss'],
        });
      }

      // Stale drafts the PR-ready routine closed lately (pr-sweep.ts): one informational card, so you see what was closed.
      const closures = recentClosures(ws.id);
      const closedText = closedCardText(closures);
      if (closedText) {
        const id = `system:pr-closed:${ws.id}`;
        // A dismissal holds until another PR is closed.
        this.stableKeys.set(id, { key: `closed|${closures.map((c) => c.url).join(',')}`, legacy: '' });
        items.push({ id, workspaceId: ws.id, kind: 'system', ...closedText, orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: ['dismiss'] });
      }

      // NoMac's credit is low or the daily cap is near (cloud/nomac.ts): one card for the machine, on its first Workspace.
      const lowNomac = this.fleet.state.workspaces[0] === ws ? await nomacLow.fn() : null;
      if (lowNomac) {
        const { severity, ...text } = lowNomac;
        // A dismissal holds until it gets worse (`dismissed`), not while the numbers move.
        this.stableKeys.set('system:nomac-low', { key: `nomac|${severity}`, legacy: '' });
        items.push({
          id: 'system:nomac-low',
          workspaceId: ws.id,
          kind: 'system',
          ...text,
          orchestratorId: null,
          paneId: null,
          requestId: null,
          pr: null,
          options: [],
          actions: ['dismiss'],
        });
      }

      else if (this.fleet.state.workspaces[0] === ws) {
        // The condition cleared: a dismissal ends with it, so the card shows again if it comes back.
        this.stableKeys.delete('system:nomac-low');
        db.prepare(`DELETE FROM attention_dismissed WHERE id = 'system:nomac-low'`).run();
      }

      // GitHub Actions can't start jobs (billing, a spending limit, no runner; pr-sweep.ts): one card per GitHub owner, on the first Workspace.
      if (this.fleet.state.workspaces[0] === ws) {
        for (const r of activeInfra()) {
          const id = `system:actions-infra:${r.owner}`;
          // A dismissal holds until the problem returns after it cleared (a new `since`).
          this.stableKeys.set(id, { key: `infra|${r.since}`, legacy: '' });
          items.push({ id, workspaceId: ws.id, kind: 'system', ...infraCardText(r), orchestratorId: null, paneId: null, requestId: null, pr: null, options: [], actions: ['dismiss'] });
        }
      }

      const chat = await this.chatCards(ws.id, ws.orchestrators);
      // A decision or answer that names a PR in this Workspace's repo carries it, so the card can offer Merge.
      for (const item of chat) {
        const named = prRefUrls(item.chat?.refs);
        if (!named.length) continue;
        const scope = await workspaceRepos(ws.root);
        const urls = named.filter((u) => prInScope(u, scope));
        if (!urls.length) continue;
        item.pr = pickCardPr((await Promise.all(urls.map((u) => prInfo(u)))).filter((p): p is AttentionPr => !!p));
        // Checks that fail only because Actions never started: say so up front (and what the Session ran locally), so a
        // merge approval on this card is informed (merge-approvals.ts).
        if (item.pr) noteCardHead(item.id, item.pr.url, item.pr.headSha);
        const note = item.pr ? await ciNote(item.pr, item.requestId, item.orchestratorId, ws.id) : null;
        if (note && !item.summary.startsWith(note)) item.summary = `${note}\n\n${item.summary}`;
      }
      items.push(...chat);
      // A decision that carries a PR stands for it: its separate PR card would be the same work twice (card-dedupe.ts).
      const carried = new Set(chat.filter((i) => i.chat?.kind === 'decision' && i.pr).map((i) => i.pr!.url));
      if (carried.size) items = items.filter((i) => !(i.kind === 'pr' && i.pr && carried.has(i.pr.url)));

      const done = db.prepare(`SELECT json FROM attention_done WHERE workspace_id = ?`).all(ws.id) as { json: string }[];
      for (const row of done) {
        let item = JSON.parse(row.json) as AttentionItem;
        // Cards from before "done" meant delivered: "<name> finished" for any turn end. Drop them.
        if (item.title.endsWith(' finished')) {
          db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(item.id);
          continue;
        }
        // A finished Session that has since got blocked is covered by its blocked card; a PR card it opened is merged into this one below.
        if (items.some((i) => i.orchestratorId === item.orchestratorId && (i.kind === 'blocked' || i.kind === 'approval'))) continue;
        const o = item.orchestratorId ? ws.orchestrators.find((x) => x.id === item.orchestratorId) : undefined;
        if (item.orchestratorId && !o) {
          // Its Session closed: the question went with it (a reopened one asks again on its next turn).
          if (closedForGood(item.orchestratorId, targets)) db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(item.id);
          continue;
        }
        if (!shows(item.orchestratorId)) continue;
        const pr = o ? await this.prFor(o) : null;
        if (o) {
          const raw = item.summary;
          const written = situation('done', `done|${item.id}|${raw.length}|${raw.slice(0, 40)}`, `${await this.contextFor(o, o.leadPaneId, 'none')}\n\nIts closing reply: ${raw}${pr ? `\nOpen PR: ${pr.repo}#${pr.number} "${pr.title}", checks ${pr.checks ?? 'none'}` : ''}`, () => this.soon());
          item = { ...item, summary: written ?? summarise(raw, 300), headline: written };
        }
        if (pr) {
          item.pr = pr;
          item.actions = ['merge', 'open', ...(o?.session ? (['close'] as const) : []), 'dismiss'];
          // The finished session's card carries its PR; drop the separate PR card.
          const dup = items.findIndex((i) => i.kind === 'pr' && i.pr?.url === pr.url);
          if (dup >= 0) items.splice(dup, 1);
        }
        items.push(item);
      }

      // Cards cleared into the history during this build (cleared.ts): left out of the list it publishes.
      const clearedNow = new Set<string>();
      // A card whose PR merged or closed since the last build (outside a card's Merge): cleared once every PR it covers
      // is merged or closed (else the live card carries the next one). A live prompt's card stays as "✓ Merged" / "Closed".
      for (const p of [...(this.items.get(ws.id) ?? []), ...(this.recoveringItems.get(ws.id) ?? [])]) {
        if (!p.pr || settled(p.pr) || items.some((i) => i.id === p.id && i.pr?.url === p.pr!.url)) continue;
        const fresh = await prInfo(p.pr.url);
        if (fresh && settled(fresh) && clearsOnMerge(p)) {
          if (await this.clearIfSettled(p, fresh)) clearedNow.add(p.id);
        } else if (fresh && settled(fresh)) this.settle(gateMerge({ ...p, pr: fresh, actions: [...p.actions] }));
      }
      db.prepare(`DELETE FROM attention_settled WHERE workspace_id = ? AND at < ?`).run(ws.id, Date.now() - SETTLED_TTL_MS);
      for (const row of db.prepare(`SELECT json FROM attention_settled WHERE workspace_id = ?`).all(ws.id) as { json: string }[]) {
        const kept = JSON.parse(row.json) as AttentionItem;
        // A "✓ Merged" / "Closed" card kept before such cards cleared themselves: it goes now, into the history.
        if (settled(kept.pr) && clearsOnMerge(kept)) {
          if (await this.clearIfSettled(kept, kept.pr!)) clearedNow.add(kept.id);
          else db.prepare(`DELETE FROM attention_settled WHERE id = ?`).run(kept.id);
          continue;
        }
        const at = items.findIndex((i) => i.id === kept.id);
        // The live card wins while it still has a PR (a reopened PR, a new question); else the kept one takes its place.
        if (at >= 0 && items[at]!.pr) continue;
        if (at >= 0) items.splice(at, 1, kept);
        else items.push(kept);
      }

      // A question card whose request is done or cancelled, and a card whose PRs are all merged (a chat card naming only
      // merged PRs): cleared into the history rather than left for you to dismiss.
      for (const item of items) {
        if (clearedNow.has(item.id) || this.dismissed(item)) continue;
        const ended = endedRequest(item, item.requestId ? getRequest(item.requestId) : null);
        if (ended) {
          this.autoClear(item, ended, []);
          clearedNow.add(item.id);
        } else if (settled(item.pr) && (await this.clearIfSettled(item, item.pr!))) clearedNow.add(item.id);
      }
      if (clearedNow.size) items = items.filter((i) => !clearedNow.has(i.id));

      for (const item of items) {
        // Every card with a PR: Merge when it can be merged, else the reason (merge-gate.ts).
        gateMerge(item);
        const media = this.mediaFor(item, ws.orchestrators);
        if (media.length) item.media = media;
        // The card's two short lines and its "⚠ Check" line (card-text.ts). A blocked / PR / done card's situation is
        // already short (or still being written): no second model call for it.
        this.cardText.apply(item, { generate: item.kind !== 'blocked' && item.kind !== 'pr' && item.kind !== 'done' });
      }

      const split = await this.recover(ws.id, items);

      const order = { approval: 0, blocked: 1, plan: 2, ops: 2, pr: 3, answer: 4, report: 4, done: 5, system: 6 } as const;
      const listed = split.visible
        .filter((i) => !this.dismissed(i))
        .map((i) => retarget(i, this.targetsFor(i)))
        .sort((a, b) => order[a.kind] - order[b.kind] || b.at - a.at);
      // Snoozed cards (snooze.ts) leave the list until their time is up or they change; the rest show.
      expireSnoozes();
      const { visible, snoozed } = splitSnoozed(listed, snoozesFor(ws.id), ws.id);
      this.items.set(ws.id, visible);
      this.snoozedItems.set(ws.id, snoozed);
      this.recoveringItems.set(ws.id, split.recovering.map((i) => retarget(i, this.targetsFor(i))));
      this.publish(ws.id, visible);
      this.armWake();
    }
    return phasesChanged;
  }
}
