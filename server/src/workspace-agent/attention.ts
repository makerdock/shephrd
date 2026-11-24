import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Agent, AgentStatus, AttentionItem, AttentionMedia, AttentionPr, ChatMessage, OutcomeDecisionKind, Orchestrator, RequestRecord, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { db } from '../store/db.ts';
import type { PromptParser } from '../prompts/parse.ts';
import { promptCard } from '../prompts/pending.ts';
import { secretCard, secretRequests } from '../secrets/requests.ts';
import type { WorkspaceAgents } from './agent.ts';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { getRequest, listChatRequests, listRequests, requestForSession, saveRequest } from './ledger.ts';
import { anchorMessage, answerItem, decisionItem, pendingChat, resolveDecision } from './chat-cards.ts';
import { gateMerge, mergeBlocker, mergeChoice, pickCardPr, prRefUrls } from './merge-gate.ts';
import { asksUser, markDone, onActed, phaseOf, showsCards, stillRunning } from './phase.ts';
import { closeSession, sendToSession, unsaved } from './sessions.ts';
import { applyDecision, autoCloseReason, awaitingUser, closeReady, decisionPrompt, decisionReport, decisionsFor, deliveryTitle, OutcomeError, outcomeOf } from './outcomes.ts';
import { closedTab, wasReopened } from './archive.ts';
import { closedForGood, retarget, type TargetSources } from './card-targets.ts';
import { learnDecision, learnOutcome } from '../memory/learn.ts';
import { artifactMedia, mediaUrl, mergeMedia, prBodyMedia, servablePath, type PrMedia } from '../media/media.ts';
import { artifactDir, getArtifact } from '../artifacts/store.ts';
import path from 'node:path';
import { headlessEnv, prInScope, prRepo, workspaceRepos } from './scope.ts';
import { CardText, HEADLINE_MAX } from './card-text.ts';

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
 */

const run = promisify(execFile);
const PATH = `${process.env.PATH ?? ''}:/opt/homebrew/bin:/usr/local/bin`;

db.exec(`
  CREATE TABLE IF NOT EXISTS attention_done (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attention_dismissed (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL);
`);

const prCache = new Map<string, { at: number; pr: AttentionPr | null }>();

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
        options: { model: 'haiku', maxTurns: 1, tools: [], persistSession: false, settingSources: [], env: headlessEnv() },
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
/** A Project is auto-closed only after its lead has been quiet this long (so a just-merged PR isn't mid-conversation). */
const AUTO_CLOSE_QUIET_MS = 60_000;

const defaultBranches = new Map<string, string>();
/** The repo's default branch (`origin/HEAD`), else `main`. */
async function defaultBranch(root: string | null): Promise<string> {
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
const prMediaCache = new Map<string, PrMedia[]>();

/** The QA media a PR's body shows (empty until `prInfo` has read it). */
export const prMedia = (url: string): PrMedia[] => prMediaCache.get(url) ?? [];

export async function prInfo(url: string): Promise<AttentionPr | null> {
  const hit = prCache.get(url);
  if (hit && Date.now() - hit.at < PR_TTL_MS) return hit.pr;
  let pr: AttentionPr | null = null;
  try {
    const { stdout } = await run('gh', ['pr', 'view', url, '--json', 'number,title,additions,deletions,author,state,isDraft,reviewDecision,mergeable,statusCheckRollup,headRepository,headRepositoryOwner,baseRefName,headRefName,updatedAt,body'], {
      timeout: 15_000,
      env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' },
    });
    const j = JSON.parse(stdout);
    const checks: { conclusion?: string; state?: string; status?: string }[] = j.statusCheckRollup ?? [];
    const isFailing = (c: (typeof checks)[number]) => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED'].includes(c.conclusion ?? c.state ?? '');
    const isPending = (c: (typeof checks)[number]) => (!!c.status && c.status !== 'COMPLETED') || c.state === 'PENDING';
    const failingCount = checks.filter(isFailing).length;
    const pendingCount = checks.filter((c) => !isFailing(c) && isPending(c)).length;
    const failing = failingCount > 0;
    const pending = pendingCount > 0;
    pr = {
      url,
      number: j.number ?? null,
      repo: url.match(/github\.com\/([^/]+\/[^/]+)\/pull/)?.[1] ?? null,
      title: j.title ?? url,
      additions: j.additions ?? null,
      deletions: j.deletions ?? null,
      author: j.author?.login ?? null,
      state: j.state === 'MERGED' ? 'merged' : j.state === 'CLOSED' ? 'closed' : j.isDraft ? 'draft' : 'open',
      checks: checks.length ? (failing ? 'failing' : pending ? 'pending' : 'passing') : null,
      reviewDecision: j.reviewDecision || null,
      mergeable: j.mergeable === 'MERGEABLE' ? true : j.mergeable === 'CONFLICTING' ? false : null,
      base: j.baseRefName ?? null,
      head: j.headRefName ?? null,
      checkCounts: checks.length ? { passing: checks.length - failingCount - pendingCount, failing: failingCount, pending: pendingCount } : null,
      updatedAt: j.updatedAt ? Date.parse(j.updatedAt) || null : null,
    };
    prMediaCache.set(url, prBodyMedia(typeof j.body === 'string' ? j.body : '', pr.repo, pr.head ?? null));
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
export async function mergePr(ref: string, cwd?: string): Promise<{ merged: boolean; url?: string; reason?: string; output?: string }> {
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
  if (pr.state === 'merged') return { merged: true, url, output: 'already merged' };
  if (pr.state !== 'open') return { merged: false, url, reason: `It is ${pr.state}.` };
  if (pr.checks === 'failing') return { merged: false, url, reason: 'Checks are failing: send the Session to fix them.' };
  if (pr.checks === 'pending') return { merged: false, url, reason: 'Checks are still running: add a routine and merge when green.' };
  if (pr.mergeable === false) return { merged: false, url, reason: 'It has conflicts with its base: send the Session to rebase and push.' };
  const method = process.env.SHEPHRD_MERGE_METHOD ?? 'squash';
  try {
    const { stdout, stderr } = await run('gh', ['pr', 'merge', url, `--${method}`], { timeout: 60_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
    prCache.delete(url);
    return { merged: true, url, output: (stdout || stderr).trim() };
  } catch (err) {
    return { merged: false, url, reason: (err as Error).message.slice(0, 400) };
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

export class Attention {
  private fleet: Fleet;
  private agents: WorkspaceAgents;
  private prompts: PromptParser;
  private emit: (ev: ServerEvent) => void;
  private last = new Map<string, string>();
  private timer: NodeJS.Timeout | null = null;
  private items = new Map<string, AttentionItem[]>();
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
    fleet.on('event', (ev: ServerEvent) => {
      if (ev.type === 'state' || ev.type === 'state-patch') this.retargetAll();
      if (ev.type === 'state' || ev.type === 'state-patch' || ev.type === 'workspace-agent' || ev.type === 'request' || ev.type === 'plan') this.soon();
      // A card's agent said something (a commit, a push, a PR, an answer): its card may have changed.
      if (ev.type === 'messages' && ev.paneIds.some((p) => this.cardPanes.has(p))) this.soon();
    });
    // You (or the Workspace agent) sent a Session something: its cards wait for its next turn, now rather than later.
    onActed(() => this.soon());
    fleet.on('agent-status', (e: { orchestrator: Orchestrator; agent: Agent; from: AgentStatus; to: AgentStatus }) => this.onStatus(e));
    setInterval(() => this.soon(), 60_000);
    // The old `[sweep]` of stuck Sessions is gone: the Session health check (health.ts, a built-in reminder) replaced it.
    this.soon();
  }

  /** The list as served: each card's tab and pane checked against the fleet right now, not as of the last rebuild. */
  list(workspaceId: string): AttentionItem[] {
    const items = this.items.get(workspaceId) ?? [];
    const src = this.targets(workspaceId);
    return items.map((i) => retarget(i, src));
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
      const src = this.targets(wsId);
      const next = items.map((i) => retarget(i, src));
      if (next.every((i, n) => i === items[n])) continue;
      this.items.set(wsId, next);
      this.publish(wsId, next);
    }
  }

  private publish(workspaceId: string, items: AttentionItem[]) {
    this.cardPanes = new Set([...this.items.values()].flat().flatMap((i) => (i.paneId ? [i.paneId] : [])));
    for (const o of this.fleet.orchestrators()) if ([...this.items.values()].flat().some((i) => i.orchestratorId === o.id)) this.cardPanes.add(o.leadPaneId);
    const json = JSON.stringify(items);
    if (this.last.get(workspaceId) === json) return;
    this.last.set(workspaceId, json);
    this.emit({ type: 'attention', workspaceId, items });
  }

  soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.rebuild().catch((err) => console.error('[attention] rebuild failed:', (err as Error).message));
    }, 1000);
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
  /** Sessions the Workspace agent was already told can't auto-close (unsaved work), so it hears it once. */
  private autoCloseRefused = new Set<string>();
  private async autoClose(o: Orchestrator) {
    if (o.needsYou || o.status === 'working' || stillRunning(o) || this.autoCloseTried.has(o.id) || wasReopened(o.id)) return;
    const lead = o.agents.find((a) => a.paneId === o.leadPaneId);
    if (lead && Date.now() - lead.lastActivityAt < AUTO_CLOSE_QUIET_MS) return;
    const prs = await this.prsOf(o);
    const req = requestForSession(o.session?.requestId ?? null, o.leadPaneId);
    const outcome = outcomeOf(req, o.session?.outcome);
    // A non-PR Session with no PR and nothing delivered has nothing to decide on: skip the git lookup.
    if (outcome === 'pr' && !prs.length) return;
    const main = await defaultBranch(this.fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null);
    // Outcome first: a merged supporting PR never closes a plan/ops/answer Session; only its own delivery does.
    const reason = autoCloseReason(outcome, req, prs, main);
    if (!reason) return;
    this.autoCloseTried.add(o.id);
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
      if (!out.closed) {
        this.autoCloseTried.delete(o.id);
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
    const root = this.fleet.state.workspaces.find((w) => w.id === o.workspaceId)?.root ?? null;
    const wt = o.session?.path && root && o.session.path !== root ? o.session.path : null;
    const dirty = wt ? await unsaved(wt) : [];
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

  dismiss(id: string): boolean {
    for (const list of this.items.values()) {
      const item = list.find((i) => i.id === id);
      if (!item) continue;
      db.prepare(`INSERT OR REPLACE INTO attention_dismissed (id, fingerprint, at) VALUES (?, ?, ?)`).run(id, this.fingerprint(item), Date.now());
      if (item.kind === 'done') db.prepare(`DELETE FROM attention_done WHERE id = ?`).run(id);
      this.soon();
      return true;
    }
    return false;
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
  async merge(id: string, url?: string | null): Promise<string> {
    const item = [...this.items.values()].flat().find((i) => i.id === id);
    if (!item?.pr) throw new Error('not a PR item');
    const prUrl = item.pr.url;
    if (url && url !== prUrl) throw new Error(`That card's PR is ${prUrl}, not ${url}.`);
    const ws = [...this.items.entries()].find(([, list]) => list.includes(item))?.[0];
    const root = this.fleet.state.workspaces.find((w) => w.id === ws)?.root ?? null;
    const scope = await workspaceRepos(root);
    if (!prInScope(prUrl, scope)) throw new Error(foreignReason(prUrl, scope));
    prCache.delete(prUrl);
    const pr = await prInfo(prUrl);
    if (!pr) throw new Error('gh could not read that PR.');
    if (pr.state === 'merged') {
      this.resolveMerged(item, pr);
      return 'already merged';
    }
    const blocker = mergeBlocker(pr);
    if (blocker) throw new Error(`It can't be merged: ${blocker}.`);
    const method = process.env.SHEPHRD_MERGE_METHOD ?? 'squash';
    const { stdout, stderr } = await run('gh', ['pr', 'merge', prUrl, `--${method}`], { timeout: 60_000, env: { ...process.env, PATH, GH_PROMPT_DISABLED: '1' } });
    prCache.delete(prUrl);
    this.resolveMerged(item, pr);
    return (stdout || stderr).trim();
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
    const requestId = id.startsWith('outcome:') ? id.slice('outcome:'.length) : '';
    const r = requestId ? getRequest(requestId) : null;
    if (!r || !r.delivery) throw new OutcomeError(404, 'no such delivered outcome');
    const d = r.delivery;
    const decision = applyDecision(r, kind, note);
    saveRequest(r);
    // An answer from the Workspace agent's own chat: nothing to pass on, and the agent needn't hear "the user read it".
    if (r.chat) {
      this.emit({ type: 'request', request: r });
      this.soon();
      return { decision: decision.kind, sentTo: null };
    }
    const oid = d.orchestratorId ?? r.sessions.at(-1)?.orchestratorId ?? null;
    const o = oid ? this.fleet.orchestrators().find((x) => x.id === oid) : undefined;
    const prompt = decisionPrompt(d, decision);
    let sentTo: string | null = null;
    if (prompt && o) {
      await sendToSession(o, prompt, null);
      sentTo = o.id;
    }
    const name = o?.name ?? r.sessions.find((x) => x.orchestratorId === oid)?.label ?? r.text;
    this.agents.get(r.workspaceId).report(decisionReport(name, oid, r.id, d, decision, !!o));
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
   * artifact, and the images and videos in its PR's body. A PR image that is a path in the repo is served from the
   * Session's worktree when it is there (a private repo's raw URL wouldn't load), else from raw.githubusercontent.
   */
  private mediaFor(item: AttentionItem, orchestrators: readonly Orchestrator[]): AttentionMedia[] {
    const req = item.requestId ? getRequest(item.requestId) : null;
    const artifactId = item.delivery?.artifactId ?? req?.delivery?.artifactId ?? null;
    const a = artifactId ? getArtifact(artifactId) : null;
    const o = item.orchestratorId ? orchestrators.find((x) => x.id === item.orchestratorId) : undefined;
    const worktree = o?.session?.path ?? null;
    const fromPr = item.pr
      ? prMedia(item.pr.url).map(({ repoPath, ...m }) => {
          const local = repoPath && worktree ? servablePath(path.join(worktree, repoPath)) : null;
          return local ? { ...m, url: mediaUrl(local) } : m;
        })
      : [];
    return mergeMedia([req?.media, item.delivery?.media ?? req?.delivery?.media, a ? artifactMedia(a, artifactDir(a)) : null, fromPr]);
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

  private fingerprint(i: AttentionItem): string {
    // A chat card keys on its text, not its PR: a dismissed decision doesn't come back because a check finished.
    return i.pr && !i.chat ? `${i.pr.state}:${i.pr.checks}:${i.pr.additions}:${i.pr.deletions}` : `${i.summary.length}:${i.summary.slice(0, 60)}`;
  }

  private dismissed(i: AttentionItem): boolean {
    const row = db.prepare(`SELECT fingerprint FROM attention_dismissed WHERE id = ?`).get(i.id) as { fingerprint: string } | undefined;
    return !!row && row.fingerprint === this.fingerprint(i);
  }

  private async rebuild() {
    let phasesChanged = false;
    for (const ws of this.fleet.state.workspaces) {
      // One Workspace failing (a gh hiccup, a bad row) must not leave every other Workspace's cards stale.
      try {
        if (await this.rebuildWorkspace(ws)) phasesChanged = true;
      } catch (err) {
        console.error(`[attention] rebuild ${ws.id} failed:`, (err as Error).message);
      }
    }
    if (phasesChanged) this.fleet.publishStateSoon();
  }

  /** One Workspace's cards. Returns whether any of its Projects changed phase. */
  private async rebuildWorkspace(ws: Fleet['state']['workspaces'][number]): Promise<boolean> {
    let phasesChanged = false;
    const targets = this.targets(ws.id);
    {
      const items: AttentionItem[] = [];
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
        if (!o.needsYou) continue;
        const lead = o.agents[0];
        // A prompt the plugin's hooks captured (prompts/pending.ts): its own card, answered without touching the screen.
        const card = promptCard(ws.id, o);
        if (card) {
          items.push(card);
          continue;
        }
        const blockedPane = lead?.status === 'blocked' ? lead.paneId : (o.spawned.find((w) => w.status === 'blocked')?.paneId ?? null);
        if (!blockedPane) continue;
        const parsed = this.fleet.channel(blockedPane) ? await this.prompts.prompt(blockedPane).catch(() => null) : null;
        const prompt = parsed?.status === 'ready' ? parsed.prompt : null;
        const who = blockedPane === lead?.paneId ? o.name : `A Worker of ${o.name}`;
        const question = prompt?.question ?? 'waiting on you';
        const fallback = summarise((await this.fleet.lastMessage(blockedPane).catch(() => null)) ?? '', 300);
        const written = situation('blocked', `${blockedPane}|${question}`, await this.contextFor(o, blockedPane, question), () => this.soon());
        items.push({
          id: `blocked:${blockedPane}`,
          workspaceId: ws.id,
          kind: 'blocked',
          title: prompt?.question ? `${who}: ${prompt.question}` : `${who} is waiting on you`,
          summary: written ?? fallback,
          headline: written,
          at: lead?.lastActivityAt ?? Date.now(),
          orchestratorId: o.id,
          paneId: blockedPane,
          requestId: o.session?.requestId ?? null,
          pr: await this.prFor(o),
          options: prompt?.options ?? [],
          actions: prompt?.options.length ? ['answer', 'open'] : ['open'],
        });
      }

      // PRs: from the ledger and from Projects' reported plans; open ones only.
      const urls = new Map<string, { title: string; requestId: string | null; orchestratorId: string | null; at: number }>();
      for (const r of listRequests(ws.id, 40)) {
        for (const p of r.prs) urls.set(p.url, { title: r.text, requestId: r.id, orchestratorId: r.sessions.at(-1)?.orchestratorId ?? null, at: r.updatedAt });
      }
      for (const o of ws.orchestrators) {
        if (o.level !== 'project') continue;
        const pr = await this.prFor(o);
        if (pr && !urls.has(pr.url)) urls.set(pr.url, { title: pr.title, requestId: o.session?.requestId ?? null, orchestratorId: o.id, at: o.lastActivityAt || Date.now() });
        for (const p of o.plan?.pullRequests ?? []) {
          if (p.url && (p.state === 'review' || p.state === 'approved')) urls.set(p.url, urls.get(p.url) ?? { title: p.title, requestId: o.session?.requestId ?? null, orchestratorId: o.id, at: o.plan!.updatedAt });
        }
      }
      for (const [url, src] of urls) {
        // Its session is working or was just handed something: the PR card waits for its next finished turn.
        if (!shows(src.orchestratorId)) continue;
        // Already shown on that session's blocked card.
        if (items.some((i) => i.pr?.url === url)) continue;
        const pr = await prInfo(url);
        if (!pr || pr.state === 'merged' || pr.state === 'closed') continue;
        const o = src.orchestratorId ? ws.orchestrators.find((x) => x.id === src.orchestratorId) : undefined;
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
          title: deliveryTitle(d, name),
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

      const chat = await this.chatCards(ws.id, ws.orchestrators);
      // A decision or answer that names a PR in this Workspace's repo carries it, so the card can offer Merge.
      for (const item of chat) {
        const named = prRefUrls(item.chat?.refs);
        if (!named.length) continue;
        const scope = await workspaceRepos(ws.root);
        const urls = named.filter((u) => prInScope(u, scope));
        if (!urls.length) continue;
        item.pr = pickCardPr((await Promise.all(urls.map((u) => prInfo(u)))).filter((p): p is AttentionPr => !!p));
      }
      items.push(...chat);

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

      for (const item of items) {
        // Every card with a PR: Merge when it can be merged, else the reason (merge-gate.ts).
        gateMerge(item);
        const media = this.mediaFor(item, ws.orchestrators);
        if (media.length) item.media = media;
        // The card's two short lines and its "⚠ Check" line (card-text.ts). A blocked / PR / done card's situation is
        // already short (or still being written): no second model call for it.
        this.cardText.apply(item, { generate: item.kind !== 'blocked' && item.kind !== 'pr' && item.kind !== 'done' });
      }

      const order = { approval: 0, blocked: 1, plan: 2, ops: 2, pr: 3, answer: 4, done: 5 } as const;
      const visible = items
        .filter((i) => !this.dismissed(i))
        .map((i) => retarget(i, targets))
        .sort((a, b) => order[a.kind] - order[b.kind] || b.at - a.at);
      this.items.set(ws.id, visible);
      this.publish(ws.id, visible);
    }
    return phasesChanged;
  }
}
