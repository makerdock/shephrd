import express, { type Request, type Response } from 'express';
import { markDelivered } from './review-triage.ts';
import type {
  PrCommentRequest,
  PrDelivery,
  PrDiffSide,
  PrInlineCommentRequest,
  PrLineComment,
  PrMergeMethod,
  PrMergeRequest,
  PrReplyRequest,
  PrReviewEvent,
  PrReviewRequest,
  PrSessionLink,
  PrWriteResult,
  PullRequestDetail,
  PullRequestDiffTooLarge,
} from '@shephrd/shared';
import { GithubError, parseFullName } from '../github/gh.ts';
import type { PrGithub, PrRef } from '../github/pr-detail.ts';
import { redact } from '../redact.ts';
import { prInScope } from './scope.ts';

/**
 * The PR viewer's server side (docs/API.md "PR viewer"): one PR of a Workspace's repo read in full, its raw diff, and
 * the review writes, each also delivered to the Session that owns the PR so the user can assign changes from the viewer.
 *
 * - Scope: only a PR in one of the Workspace's own repos (`scope.ts` `workspaceRepos` + `prInScope`) is read or
 *   written; anything else is a 403 before `gh` is asked. `?repo=` defaults to the Workspace's repo.
 * - Ownership: `Attention.prSession`, the same sources as the Pull requests list (`session-prs.ts` `betterSource`:
 *   ledger, plans, "Opened PR" records), then the live or closed Session on the PR's branch.
 * - Delivery (`deliverText`): a live Session gets the text typed into its Lead (`session-chat.ts` `messageLead`, the
 *   app's own chat path, without answering a decision); a closed one is reopened (`archive.ts` `reopenSession`, the
 *   app's Reopen) and gets it once its agent is ready (`deliverWhenReady`); with no Session, the Workspace agent gets it
 *   (`WorkspaceAgent.send`, as the user typing in its chat) with a line asking it to start one. `sendToSession: false`
 *   skips it. A failed delivery is reported in `delivered.error` and never undoes the GitHub write.
 *
 * GitHub I/O and its cache are `github/pr-detail.ts` `PrGithub`; everything with effects is injected (`PrReviewDeps`),
 * so tests run on a fake `gh` and fake panes.
 */

export class PrReviewError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ReopenedTab {
  tabId: string;
  paneId: string;
}

export interface PrReviewDeps {
  github: PrGithub;
  /** The Workspace's folder, or undefined when there is no such Workspace. */
  workspaceRoot: (workspaceId: string) => string | null | undefined;
  /** `scope.ts` `workspaceRepos`: lowercased `owner/name`s, the remote's as written first, then what `gh` resolved it to. */
  repos: (root: string | null) => Promise<Set<string>>;
  /** `Attention.prSession`. */
  session: (workspaceId: string, url: string, head: string | null) => Promise<PrSessionLink | null>;
  /** Type into a live Session's Lead, as the user. */
  toSession: (orchestratorId: string, text: string) => Promise<void>;
  /** Reopen a closed Session; `text` reaches it when its agent is ready. Returns the new tab. */
  reopen: (closedId: string, text: string) => Promise<ReopenedTab>;
  /** Type into a tab this service just reopened, once its agent is ready (it may not be in the fleet's state yet). */
  toReopened: (tab: ReopenedTab, text: string) => Promise<void> | void;
  /** Send the Workspace agent a message, as the user. */
  toWorkspaceAgent: (workspaceId: string, text: string) => Promise<void> | void;
  /** After a merge: re-read the PR's status so cards and lists see it now. */
  afterMerge?: (url: string) => void;
}

/** GitHub's own limit for a comment body. */
const MAX_BODY = 65_536;
const MAX_REVIEW_COMMENTS = 100;
const NUMBER = /^\d{1,9}$/;
const SHA = /^[0-9a-f]{40}$/i;
const NODE_ID = /^[A-Za-z0-9_=-]{1,200}$/;
/**
 * How long a reopen this service started is remembered: until the fleet's state lists the new tab, `prSession` still
 * names the closed record, and a second write must go to that tab, not reopen the record again.
 */
const REOPEN_MEMORY_MS = 10 * 60_000;

// ---- Messages (pure) ---------------------------------------------------------------------------

/**
 * The diff lines up to `line` on `side` from a file's `patch`: the range from `startLine`, or three lines before it,
 * at most `max`, each as `> ` quoted. Null when the patch doesn't show that line.
 */
export function excerpt(patch: string | null | undefined, line: number, side: PrDiffSide = 'RIGHT', startLine?: number | null, max = 6): string | null {
  if (!patch) return null;
  const rows: { old: number | null; new: number | null; text: string }[] = [];
  let o = 0;
  let n = 0;
  for (const raw of patch.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      continue;
    }
    if (raw.startsWith('\\')) continue;
    if (raw.startsWith('+')) rows.push({ old: null, new: n++, text: raw });
    else if (raw.startsWith('-')) rows.push({ old: o++, new: null, text: raw });
    else rows.push({ old: o++, new: n++, text: raw });
  }
  const at = (l: number) => rows.findIndex((r) => (side === 'LEFT' ? r.old : r.new) === l);
  const end = at(line);
  if (end === -1) return null;
  const from = startLine && startLine < line ? at(startLine) : -1;
  const begin = Math.max(from === -1 ? end - 3 : from, end - max + 1, 0);
  return quote(rows.slice(begin, end + 1).map((r) => r.text));
}

/** The last `max` lines of a review comment's `diff_hunk` (it ends at the commented line), quoted. */
export function hunkTail(hunk: string | null | undefined, max = 4): string | null {
  if (!hunk) return null;
  const lines = hunk.split('\n').filter((l) => !l.startsWith('@@'));
  return lines.length ? quote(lines.slice(-max)) : null;
}

const quote = (lines: string[]) => redact(lines.map((l) => `> ${l}`.trimEnd()).join('\n'));

const where = (c: { path: string; line: number; startLine?: number | null; side?: PrDiffSide | null }) =>
  `${c.path}:${c.startLine && c.startLine !== c.line ? `${c.startLine}-` : ''}${c.line} (${c.side ?? 'RIGHT'})`;

const header = (kind: 'review' | 'comment', d: Pick<PullRequestDetail, 'number' | 'url'>) => `[PR ${kind} from the user on #${d.number}] ${d.url}`;
const ASK_THREAD = 'Address this on the PR branch, push, and reply on the thread when done.';

/** An inline comment as the Session reads it. */
export function inlineMessage(d: Pick<PullRequestDetail, 'number' | 'url' | 'files'>, c: PrLineComment, hunk: string | null): string {
  const lines = excerpt(d.files.find((f) => f.path === c.path)?.patch, c.line, c.side, c.startLine) ?? hunkTail(hunk);
  return [header('review', d), where(c), ...(lines ? [lines] : []), c.body.trim(), '', ASK_THREAD].join('\n');
}

/** A reply in a thread, quoting where the thread is and how it starts. */
export function replyMessage(d: Pick<PullRequestDetail, 'number' | 'url' | 'threads'>, commentId: number, body: string): string {
  const t = d.threads.find((x) => x.comments.some((c) => c.databaseId === commentId));
  const lines: string[] = [header('review', d)];
  if (t) {
    const line = t.line ?? t.originalLine;
    lines.push(`Reply in the thread on ${line ? where({ path: t.path, line, startLine: t.startLine, side: t.side }) : t.path}${t.isOutdated ? ' (outdated)' : ''}`);
    const tail = hunkTail(t.diffHunk, 3);
    if (tail) lines.push(tail);
    const first = t.comments[0];
    if (first) lines.push(`${first.author ?? 'Someone'} wrote: ${redact(first.body.trim().split('\n')[0] ?? '').slice(0, 300)}`);
  } else {
    lines.push('Reply in a review thread');
  }
  lines.push(body.trim(), '', ASK_THREAD);
  return lines.join('\n');
}

/** A conversation comment. */
export function commentMessage(d: Pick<PullRequestDetail, 'number' | 'url'>, body: string): string {
  return [header('comment', d), body.trim(), '', 'Address this on the PR branch, push, and reply on the PR when done.'].join('\n');
}

const EVENT_WORDS: Record<PrReviewEvent, string> = { APPROVE: 'Approved', REQUEST_CHANGES: 'Requested changes', COMMENT: 'Commented' };

/**
 * A review: its verdict, summary and every line comment, numbered, in one message. An approval's body and comments are
 * notes, not an assignment: the Session is told the PR is approved and to change something only if a note asks for it.
 */
export function reviewMessage(d: Pick<PullRequestDetail, 'number' | 'url' | 'files'>, event: PrReviewEvent, body: string, comments: readonly PrLineComment[]): string {
  const approve = event === 'APPROVE';
  const out = [header('review', d), EVENT_WORDS[event]];
  if (body.trim()) out.push(approve ? `The user approved with this note: ${body.trim()}` : body.trim());
  comments.forEach((c, i) => {
    const lines = excerpt(d.files.find((f) => f.path === c.path)?.patch, c.line, c.side, c.startLine);
    out.push('', `${i + 1}. ${where(c)}`, ...(lines ? [lines] : []), c.body.trim());
  });
  out.push(
    '',
    approve
      ? 'The user approved this PR. Nothing blocks it: change something only if a note above asks for it.'
      : comments.length
        ? 'Address these on the PR branch, push, and reply on each thread when done.'
        : 'Address this on the PR branch, push, and reply on the PR when done.',
  );
  return out.join('\n');
}

/**
 * Whether a review is sent anywhere, and where: a plain approval (no body, no line comments) is not sent at all, and an
 * approval with notes goes only to a live Session. An approval never reopens a closed Session or asks the Workspace
 * agent to start one (the PR may well be a teammate's).
 */
export function reviewDelivery(event: PrReviewEvent, body: string, comments: readonly unknown[]): 'none' | 'live-only' | 'any' {
  if (event !== 'APPROVE') return 'any';
  return body.trim() || comments.length ? 'live-only' : 'none';
}

/** The Workspace agent's version: no Session owns the PR, so it is asked to start one. */
export function workspaceAgentMessage(d: Pick<PullRequestDetail, 'url' | 'headRef' | 'crossRepository'>, text: string): string {
  const branch = d.crossRepository ? `its branch (${d.headRef}, in a fork)` : `its branch ${d.headRef}`;
  return `No Session owns ${d.url}. Start a Session on ${branch} to make the changes below, and have it reply on the PR when done.\n\n${text}`;
}

// ---- Validation --------------------------------------------------------------------------------

type PrReviewResult = Awaited<ReturnType<PrGithub['review']>>;

/** GitHub's 422 for a verdict on your own PR ("Can not request changes on your own pull request"). */
const OWN_PR_REFUSAL = /your own pull request/i;

/** A verdict that can't be a review, as a plain comment: the user's words, led by what they meant. */
export function commentBody(event: PrReviewEvent, body: string): string {
  const lead = event === 'APPROVE' ? 'Approved' : 'Requested changes';
  return body.trim() ? `**${lead}:** ${body.trim()}` : `**${lead}.**`;
}

const bad = (msg: string) => new PrReviewError(400, msg);

function text(v: unknown, what: string, required = true): string {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad(`${what} is required`);
    return '';
  }
  if (typeof v !== 'string') throw bad(`${what} must be text`);
  if (required && !v.trim()) throw bad(`${what} is required`);
  if (v.length > MAX_BODY) throw bad(`${what} is longer than GitHub allows (${MAX_BODY} characters)`);
  return v;
}

function posInt(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10_000_000) throw bad(`${what} must be a line number`);
  return v;
}

function sideOf(v: unknown, what: string): PrDiffSide | undefined {
  if (v === undefined || v === null) return undefined;
  if (v !== 'LEFT' && v !== 'RIGHT') throw bad(`${what} must be LEFT or RIGHT`);
  return v;
}

/** A line comment from a request body, checked. */
export function lineComment(raw: unknown, what = 'comment'): PrLineComment {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const p = c.path;
  if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) throw bad(`${what}.path is required`);
  const line = posInt(c.line, `${what}.line`);
  const out: PrLineComment = { path: p, line, body: text(c.body, `${what}.body`) };
  const side = sideOf(c.side, `${what}.side`);
  if (side) out.side = side;
  if (c.startLine !== undefined && c.startLine !== null) {
    const start = posInt(c.startLine, `${what}.startLine`);
    if (start > line) throw bad(`${what}.startLine must not be after line`);
    out.startLine = start;
    const ss = sideOf(c.startSide, `${what}.startSide`);
    if (ss) out.startSide = ss;
  }
  return out;
}

const sendOf = (body: unknown) => (body as { sendToSession?: unknown } | null)?.sendToSession !== false;

// ---- The service -------------------------------------------------------------------------------

export interface PrTarget {
  workspaceId: string;
  ref: PrRef;
  url: string;
}

export class PrReview {
  private deps: PrReviewDeps;
  /** Closed record → the tab it is being (or was just) reopened as, so two writes close together reopen it once. */
  private reopened = new Map<string, Promise<ReopenedTab>>();
  constructor(deps: PrReviewDeps) {
    this.deps = deps;
  }

  /** The PR `number` of `repo` (default: the Workspace's), checked to be in the Workspace's repos. */
  async target(workspaceId: string, number: string, repo?: unknown): Promise<PrTarget> {
    const root = this.deps.workspaceRoot(workspaceId);
    if (root === undefined) throw new PrReviewError(404, 'Workspace not found');
    if (!NUMBER.test(number) || Number(number) < 1) throw bad('That isn’t a PR number.');
    const scope = await this.deps.repos(root);
    let name: string | undefined;
    if (repo !== undefined && repo !== '') {
      const parsed = parseFullName(repo);
      if (!parsed) throw bad('repo must be owner/name');
      name = `${parsed.owner}/${parsed.name}`;
    } else {
      // What `gh` resolved the remote to (added last) is the repo's current name.
      name = [...scope].at(-1);
      if (!name) throw new PrReviewError(409, 'This Workspace has no GitHub repo, so it has no PRs.');
    }
    const url = `https://github.com/${name}/pull/${Number(number)}`;
    if (!prInScope(url, scope)) {
      throw new PrReviewError(403, `${name} isn’t this Workspace’s repo (${scope.size ? [...scope].join(' or ') : 'none: no GitHub remote'}). Open the PR from its own Workspace.`);
    }
    const [owner, n] = name.split('/') as [string, string];
    return { workspaceId, ref: { owner, name: n, number: Number(number) }, url };
  }

  /** The PR in full, with the Session that owns it. */
  async detail(t: PrTarget, fresh = false): Promise<PullRequestDetail> {
    const d = await this.deps.github.detail(t.ref, fresh);
    return { ...d, session: await this.sessionOf(t, d) };
  }

  async diff(t: PrTarget) {
    return this.deps.github.diff(t.ref);
  }

  private sessionOf(t: PrTarget, d: PullRequestDetail): Promise<PrSessionLink | null> {
    return this.deps.session(t.workspaceId, d.url || t.url, d.crossRepository ? null : d.headRef || null).catch(() => null);
  }

  /** The last read, or a fresh one: a write needs the head commit and the patches for its message. */
  private async known(t: PrTarget): Promise<PullRequestDetail> {
    return this.deps.github.cached(t.ref) ?? this.deps.github.detail(t.ref);
  }

  /**
   * Send `text` to the PR's Session (reopening a closed one), else to the Workspace agent. Never throws. `liveOnly`: a
   * live Session or nobody (null: not sent).
   */
  async deliver(t: PrTarget, d: PullRequestDetail, text: string, liveOnly = false): Promise<PrDelivery | null> {
    let session: PrSessionLink | null = null;
    try {
      session = await this.sessionOf(t, d);
      if (session?.live && session.orchestratorId) {
        await this.deps.toSession(session.orchestratorId, text);
        return { to: 'session', orchestratorId: session.orchestratorId, reopened: false, error: null };
      }
      if (liveOnly) return null;
      if (session?.closedId) {
        const id = session.closedId;
        const prior = this.reopened.get(id);
        if (prior) {
          const tab = await prior;
          await this.deps.toReopened(tab, text);
          return { to: 'session', orchestratorId: tab.tabId, reopened: false, error: null };
        }
        const p = this.deps.reopen(id, text);
        this.reopened.set(id, p);
        p.then(
          () => void setTimeout(() => this.reopened.get(id) === p && this.reopened.delete(id), REOPEN_MEMORY_MS).unref?.(),
          () => void (this.reopened.get(id) === p && this.reopened.delete(id)),
        );
        const out = await p;
        return { to: 'session', orchestratorId: out.tabId, reopened: true, error: null };
      }
      await this.deps.toWorkspaceAgent(t.workspaceId, workspaceAgentMessage(d, text));
      return { to: 'workspace-agent', orchestratorId: null, reopened: false, error: null };
    } catch (err) {
      return { to: null, orchestratorId: session?.orchestratorId ?? null, reopened: false, error: `Posted on GitHub, but couldn’t send it to ${session ? `“${session.name}”` : 'the Workspace agent'}: ${(err as Error).message}`.slice(0, 600) };
    }
  }

  private static readonly SKIPPED: PrDelivery | null = null;

  async comment(t: PrTarget, body: PrCommentRequest | unknown) {
    const b = text((body as PrCommentRequest | null)?.body, 'body');
    const d = await this.known(t);
    const posted = await this.deps.github.comment(t.ref, b);
    const delivered = sendOf(body) ? await this.deliver(t, d, commentMessage(d, b)) : PrReview.SKIPPED;
    return { posted, delivered } satisfies PrWriteResult<typeof posted>;
  }

  async inlineComment(t: PrTarget, body: PrInlineCommentRequest | unknown) {
    const c = lineComment(body, 'comment');
    const raw = (body ?? {}) as { commitId?: unknown };
    if (raw.commitId !== undefined && (typeof raw.commitId !== 'string' || !SHA.test(raw.commitId))) throw bad('commitId must be a commit sha');
    const d = await this.known(t);
    const { diffHunk, ...posted } = await this.deps.github.inlineComment(t.ref, c, (raw.commitId as string | undefined) ?? d.headSha);
    const delivered = sendOf(body) ? await this.deliver(t, d, inlineMessage(d, c, diffHunk)) : PrReview.SKIPPED;
    return { posted, delivered } satisfies PrWriteResult<typeof posted>;
  }

  async reply(t: PrTarget, commentId: string, body: PrReplyRequest | unknown) {
    if (!NUMBER.test(commentId)) throw bad('That isn’t a comment id.');
    const b = text((body as PrReplyRequest | null)?.body, 'body');
    const d = await this.known(t);
    const { diffHunk, ...posted } = await this.deps.github.reply(t.ref, Number(commentId), b);
    void diffHunk;
    const delivered = sendOf(body) ? await this.deliver(t, d, replyMessage(d, Number(commentId), b)) : PrReview.SKIPPED;
    return { posted, delivered } satisfies PrWriteResult<typeof posted>;
  }

  async review(t: PrTarget, body: PrReviewRequest | unknown) {
    const raw = (body ?? {}) as Record<string, unknown>;
    const event = raw.event;
    if (event !== 'APPROVE' && event !== 'REQUEST_CHANGES' && event !== 'COMMENT') throw bad('event must be APPROVE, REQUEST_CHANGES or COMMENT');
    if (raw.comments !== undefined && !Array.isArray(raw.comments)) throw bad('comments must be a list');
    const list = (raw.comments as unknown[] | undefined) ?? [];
    if (list.length > MAX_REVIEW_COMMENTS) throw bad(`at most ${MAX_REVIEW_COMMENTS} comments in one review`);
    const comments = list.map((c, i) => lineComment(c, `comments[${i}]`));
    const b = text(raw.body, 'body', false);
    if (event !== 'APPROVE' && !b.trim() && !comments.length) throw bad('A review that comments or requests changes needs a body or a line comment.');
    if (raw.commitId !== undefined && (typeof raw.commitId !== 'string' || !SHA.test(raw.commitId))) throw bad('commitId must be a commit sha');
    const d = await this.known(t);
    const commit = (raw.commitId as string | undefined) ?? d.headSha;
    // GitHub refuses a verdict on your own PR (422). Known up front (the gh login wrote it): post a comment instead.
    // Unknown up front (no login, a bot or org account): GitHub's 422 below says so and the same fallback runs.
    const own = !!d.viewer && !!d.author && d.viewer.toLowerCase() === d.author.toLowerCase();
    if (own && event === 'APPROVE' && !b.trim() && !comments.length) throw bad('You can’t approve your own pull request. Add a note to post it as a comment.');
    const how = sendOf(body) ? reviewDelivery(event, b, comments) : 'none';
    const sendText = () => (how === 'none' ? Promise.resolve(PrReview.SKIPPED) : this.deliver(t, d, reviewMessage(d, event, b, comments), how === 'live-only'));
    let postedAs: 'review' | 'comment' = 'review';
    let posted: PrReviewResult;
    try {
      if (own && event !== 'COMMENT') {
        postedAs = 'comment';
        posted = await this.deps.github.review(t.ref, 'COMMENT', commentBody(event, b), comments, commit);
      } else {
        try {
          posted = await this.deps.github.review(t.ref, event, b, comments, commit);
        } catch (err) {
          if (event === 'COMMENT' || !(err instanceof GithubError) || err.status !== 422 || !OWN_PR_REFUSAL.test(err.message)) throw err;
          postedAs = 'comment';
          posted = await this.deps.github.review(t.ref, 'COMMENT', commentBody(event, b), comments, commit);
        }
      }
    } catch (err) {
      // GitHub refused: the text still reaches the Session (the user chose that), and the caller keeps it to retry.
      const delivered = await sendText();
      const status = err instanceof PrReviewError || err instanceof GithubError ? err.status : 500;
      const note = delivered?.to === 'session' ? ' Your text was still sent to the Session, and is kept here to retry.' : ' Your text is kept here to retry.';
      throw new PrReviewError(status, `${(err as Error).message}${note}`);
    }
    // The user's own review, sent (or not) as they chose here: review triage (pr-sweep.ts) leaves it.
    markDelivered(posted.databaseId, d.url);
    const delivered = await sendText();
    return { posted, delivered, postedAs } satisfies PrWriteResult<typeof posted>;
  }

  async setResolved(t: PrTarget, threadId: string, resolved: boolean) {
    if (!NODE_ID.test(threadId)) throw bad('That isn’t a thread id.');
    // The thread must be this PR's: the mutation takes any node id the server's gh login can write to.
    const has = (d: PullRequestDetail) => d.threads.some((x) => x.id === threadId);
    if (!has(await this.known(t)) && !has(await this.deps.github.detail(t.ref, true))) throw new PrReviewError(404, 'That thread isn’t on this PR.');
    const posted = await this.deps.github.setResolved(t.ref, threadId, resolved);
    return { posted, delivered: null } satisfies PrWriteResult<typeof posted>;
  }

  async merge(t: PrTarget, body: PrMergeRequest | unknown) {
    const raw = (body ?? {}) as Record<string, unknown>;
    const methods: PrMergeMethod[] = ['squash', 'merge', 'rebase'];
    if (!methods.includes(raw.method as PrMergeMethod)) throw bad('method must be squash, merge or rebase');
    if (raw.expectedHeadSha !== undefined && (typeof raw.expectedHeadSha !== 'string' || !SHA.test(raw.expectedHeadSha))) throw bad('expectedHeadSha must be a commit sha');
    const d = await this.known(t);
    const sha = (raw.expectedHeadSha as string | undefined) ?? d.headSha;
    const del = raw.deleteBranch === true && !d.crossRepository && d.headRef ? { headRef: d.headRef } : null;
    const posted = await this.deps.github.merge(t.ref, raw.method as PrMergeMethod, sha, del);
    if (posted.merged) this.deps.afterMerge?.(d.url || t.url);
    return { posted, delivered: null } satisfies PrWriteResult<typeof posted>;
  }
}

// ---- Routes ------------------------------------------------------------------------------------

function fail(res: Response, err: unknown) {
  const status = err instanceof PrReviewError || err instanceof GithubError ? err.status : 500;
  res.status(status).json({ error: (err as Error).message });
}

/**
 * The routes (docs/API.md "PR viewer"), mounted on the API router behind `http/guard.ts` (writes need `X-Shephrd`).
 * The two reads are on the LAN allowlist; the writes are not (lan/app.ts says why).
 */
export function prReviewRouter(svc: PrReview) {
  const r = express.Router();
  const base = '/workspaces/:id/pull-requests/:number';
  const target = (req: Request) => svc.target(String(req.params.id), String(req.params.number), req.query.repo);

  r.get(base, async (req, res) => {
    try {
      const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
      res.json(await svc.detail(await target(req), fresh));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get(`${base}/diff`, async (req, res) => {
    try {
      const out = await svc.diff(await target(req));
      if (out.tooLarge) {
        const body: PullRequestDiffTooLarge = { error: 'too_large', message: out.message };
        return void res.status(413).json(body);
      }
      // Not JSON, so the render-side redaction (`redactJsonBodies`) doesn't see it: redacted here.
      res.type('text/x-diff; charset=utf-8').send(redact(out.diff));
    } catch (err) {
      fail(res, err);
    }
  });

  const write = (fn: (t: PrTarget, req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(await target(req), req));
    } catch (err) {
      fail(res, err);
    }
  };

  r.post(`${base}/comments`, write((t, req) => svc.comment(t, req.body)));
  r.post(`${base}/review-comments`, write((t, req) => svc.inlineComment(t, req.body)));
  r.post(`${base}/review-comments/:commentId/replies`, write((t, req) => svc.reply(t, String(req.params.commentId), req.body)));
  r.post(`${base}/reviews`, write((t, req) => svc.review(t, req.body)));
  r.post(`${base}/threads/:threadId/resolve`, write((t, req) => svc.setResolved(t, String(req.params.threadId), true)));
  r.post(`${base}/threads/:threadId/unresolve`, write((t, req) => svc.setResolved(t, String(req.params.threadId), false)));
  r.post(`${base}/merge`, write((t, req) => svc.merge(t, req.body)));
  return r;
}
