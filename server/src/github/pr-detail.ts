import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  PrCheck,
  PrDetailState,
  PrDiffSide,
  PrFile,
  PrFileStatus,
  PrIssueComment,
  PrLineComment,
  PrMergeMethod,
  PrMergeResult,
  PrReview,
  PrReviewEvent,
  PrReviewState,
  PrThread,
  PrThreadComment,
  PrThreadState,
  PullRequestDetail,
} from '@shephrd/shared';
import { GithubError, defaultGhRunner, ghFailure, parseInclude, type GhHttp, type GhRunner } from './gh.ts';

/**
 * The PR viewer's GitHub side (docs/API.md "PR viewer"), through the server's own `gh` login like the rest of github/:
 *
 * - `detail(repo, n)`: one GraphQL query for the header, checks (status check rollup), review threads (resolved and
 *   outdated), reviews and conversation comments, plus REST `pulls/{n}/files` page by page for the patches (GraphQL has
 *   none). Cached `DETAIL_TTL_MS` per PR, concurrent reads share one; the files are cached by head commit, so a new
 *   comment re-reads only the GraphQL. Every write calls `forget`.
 * - `diff(repo, n)`: the raw unified diff (`Accept: application/vnd.github.diff`), or `{tooLarge}` when GitHub refuses.
 * - The writes: `comment`, `inlineComment`, `reply`, `review`, `setResolved`, `merge`. Bodies go as a JSON file
 *   (`--input`), never as `-f`/`-F` fields, so no text is ever read as a flag, a number or an `@file`.
 *
 * Nothing here checks scope or delivers to a Session: workspace-agent/pr-review.ts does, before and after.
 * The runner is injectable (`PrGithubDeps.run`), so tests never reach GitHub.
 */

export const DETAIL_TTL_MS = 15_000;
const FILES_TTL_MS = 10 * 60_000;
/** GitHub lists at most 3000 files of a PR (30 pages of 100). */
const MAX_FILE_PAGES = 30;
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 60_000;

const QUERY = `query($owner:String!,$name:String!,$number:Int!){
  viewer{login}
  repository(owner:$owner,name:$name){
    nameWithOwner viewerPermission
    pullRequest(number:$number){
      number url title body state isDraft isCrossRepository
      author{login avatarUrl}
      baseRefName headRefName headRefOid
      mergeable mergeStateStatus reviewDecision
      additions deletions changedFiles
      createdAt updatedAt mergedAt closedAt
      commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){pageInfo{hasNextPage} nodes{
        __typename
        ... on CheckRun{name status conclusion detailsUrl checkSuite{workflowRun{workflow{name}}}}
        ... on StatusContext{context state targetUrl}
      }}}}}}
      reviewThreads(last:100){pageInfo{hasPreviousPage} nodes{
        id path line startLine originalLine diffSide isResolved isOutdated
        resolvedBy{login} viewerCanResolve viewerCanUnresolve viewerCanReply
        comments(first:50){pageInfo{hasNextPage} nodes{id databaseId author{login avatarUrl} body createdAt url diffHunk}}
      }}
      reviews(last:100){pageInfo{hasPreviousPage} nodes{id databaseId author{login avatarUrl} state body submittedAt url}}
      comments(last:100){pageInfo{hasPreviousPage} nodes{id databaseId author{login avatarUrl} body createdAt url}}
    }
  }
}`;

/** Reviews and open threads only (review triage, `PrGithub.reviews`): none of the files, checks or comments `QUERY` reads. */
const REVIEWS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      author{login} headRefOid reviewDecision
      reviews(last:30){nodes{id databaseId author{login} state body submittedAt url commit{oid}}}
      reviewThreads(last:100){nodes{
        id path line originalLine isResolved isOutdated
        comments(first:1){nodes{author{login} body pullRequestReview{databaseId}}}
      }}
    }
  }
}`;

const PR_NODE_ID = `query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } } }`;
const MARK_READY = `mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }`;
const RESOLVE = `mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;
const UNRESOLVE = `mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}`;

// ---- Pure mapping ------------------------------------------------------------------------------

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === 'object' ? (v as J) : {});
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const time = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};
const nodes = (v: unknown): J[] => (Array.isArray(obj(v).nodes) ? (obj(v).nodes as unknown[]).map(obj) : []);
const login = (v: unknown) => str(obj(v).login);
const avatar = (v: unknown) => str(obj(v).avatarUrl);
const side = (v: unknown): PrDiffSide | null => (v === 'LEFT' || v === 'RIGHT' ? v : null);

const FILE_STATUSES: readonly PrFileStatus[] = ['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'];

/** One REST `pulls/{n}/files` entry. No patch: binary when nothing changed line-wise (a rename alone is not), else too large. */
export function toPrFile(raw: unknown): PrFile | null {
  const f = obj(raw);
  const p = str(f.filename);
  if (!p) return null;
  const status = FILE_STATUSES.includes(f.status as PrFileStatus) ? (f.status as PrFileStatus) : 'modified';
  const additions = num(f.additions) ?? 0;
  const deletions = num(f.deletions) ?? 0;
  const patch = typeof f.patch === 'string' && f.patch.length ? f.patch : null;
  const lines = additions + deletions;
  const pureMove = (status === 'renamed' || status === 'copied') && lines === 0 && !patch;
  return {
    path: p,
    previousPath: str(f.previous_filename),
    status,
    additions,
    deletions,
    patch,
    binary: !patch && lines === 0 && !pureMove && status !== 'unchanged',
    tooLarge: !patch && lines > 0,
  };
}

/** A check run or a commit status from the rollup. */
export function toPrCheck(raw: J): PrCheck | null {
  if (raw.__typename === 'StatusContext') {
    const state = (str(raw.state) ?? '').toLowerCase();
    const pending = state === 'pending' || state === 'expected';
    return { name: str(raw.context) ?? 'status', workflow: null, status: pending ? 'pending' : 'completed', conclusion: pending ? null : state || null, url: str(raw.targetUrl) };
  }
  const name = str(raw.name);
  if (!name) return null;
  const status = (str(raw.status) ?? 'completed').toLowerCase();
  return {
    name,
    workflow: str(obj(obj(obj(raw.checkSuite).workflowRun).workflow).name),
    status,
    conclusion: str(raw.conclusion)?.toLowerCase() ?? null,
    url: str(raw.detailsUrl),
  };
}

function toThreadComment(c: J): PrThreadComment {
  return { id: str(c.id) ?? '', databaseId: num(c.databaseId), author: login(c.author), avatarUrl: avatar(c.author), body: str(c.body) ?? '', createdAt: time(c.createdAt), url: str(c.url) };
}

export function toPrThread(t: J): PrThread {
  const cs = nodes(t.comments);
  return {
    id: str(t.id) ?? '',
    path: str(t.path) ?? '',
    line: num(t.line),
    startLine: num(t.startLine),
    originalLine: num(t.originalLine),
    side: side(t.diffSide),
    isResolved: t.isResolved === true,
    isOutdated: t.isOutdated === true,
    diffHunk: str(cs[0]?.diffHunk),
    resolvedBy: login(t.resolvedBy),
    viewerCanResolve: t.viewerCanResolve === true,
    viewerCanUnresolve: t.viewerCanUnresolve === true,
    viewerCanReply: t.viewerCanReply === true,
    comments: cs.map(toThreadComment),
    commentsTruncated: obj(obj(t.comments).pageInfo).hasNextPage === true,
  };
}

const REVIEW_STATES: readonly PrReviewState[] = ['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'];

export function toPrReview(r: J): PrReview {
  return {
    id: str(r.id) ?? '',
    databaseId: num(r.databaseId),
    author: login(r.author),
    avatarUrl: avatar(r.author),
    state: REVIEW_STATES.includes(r.state as PrReviewState) ? (r.state as PrReviewState) : 'COMMENTED',
    body: str(r.body) ?? '',
    submittedAt: time(r.submittedAt),
    url: str(r.url),
  };
}

export function toIssueComment(c: J): PrIssueComment {
  return { id: str(c.id) ?? '', databaseId: num(c.databaseId), author: login(c.author), avatarUrl: avatar(c.author), body: str(c.body) ?? '', createdAt: time(c.createdAt), url: str(c.url) };
}

/** The GraphQL answer plus the files → `PullRequestDetail` (without `session`, which pr-review.ts adds). Null when there is no such PR. */
export function toDetail(data: unknown, files: { files: PrFile[]; truncated: boolean }, readAt: number): PullRequestDetail | null {
  const d = obj(data);
  const repo = obj(d.repository);
  const pr = obj(repo.pullRequest);
  const number = num(pr.number);
  if (number === null) return null;
  const rollup = obj(obj(nodes(pr.commits)[0]?.commit).statusCheckRollup);
  const contexts = obj(rollup.contexts);
  const state: PrDetailState = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : pr.isDraft === true ? 'draft' : 'open';
  const perm = str(repo.viewerPermission);
  const threads = obj(pr.reviewThreads);
  const reviews = obj(pr.reviews);
  const comments = obj(pr.comments);
  return {
    repo: str(repo.nameWithOwner) ?? '',
    number,
    url: str(pr.url) ?? '',
    title: str(pr.title) ?? '',
    body: str(pr.body) ?? '',
    state,
    draft: pr.isDraft === true,
    author: login(pr.author),
    authorAvatarUrl: avatar(pr.author),
    baseRef: str(pr.baseRefName) ?? '',
    headRef: str(pr.headRefName) ?? '',
    headSha: str(pr.headRefOid) ?? '',
    crossRepository: pr.isCrossRepository === true,
    mergeable: pr.mergeable === 'MERGEABLE' ? true : pr.mergeable === 'CONFLICTING' ? false : null,
    mergeStateStatus: str(pr.mergeStateStatus),
    reviewDecision: str(pr.reviewDecision),
    additions: num(pr.additions) ?? 0,
    deletions: num(pr.deletions) ?? 0,
    changedFiles: num(pr.changedFiles) ?? files.files.length,
    createdAt: time(pr.createdAt),
    updatedAt: time(pr.updatedAt),
    mergedAt: time(pr.mergedAt),
    closedAt: time(pr.closedAt),
    checksState: str(rollup.state)?.toLowerCase() ?? null,
    checks: nodes(contexts).flatMap((c) => toPrCheck(c) ?? []),
    files: files.files,
    threads: nodes(threads).map(toPrThread),
    reviews: nodes(reviews).map(toPrReview),
    comments: nodes(comments).map(toIssueComment),
    session: null,
    truncated: {
      files: files.truncated,
      threads: obj(threads.pageInfo).hasPreviousPage === true,
      reviews: obj(reviews.pageInfo).hasPreviousPage === true,
      comments: obj(comments.pageInfo).hasPreviousPage === true,
      checks: obj(contexts.pageInfo).hasNextPage === true,
    },
    viewer: login(d.viewer),
    viewerCanMerge: perm ? (perm === 'ADMIN' || perm === 'MAINTAIN' || perm === 'WRITE') && (state === 'open' || state === 'draft') : null,
    readAt,
  };
}

/** A REST review comment (`pulls/{n}/comments`) → a thread comment. */
export function restReviewComment(raw: unknown): PrThreadComment & { diffHunk: string | null } {
  const c = obj(raw);
  return {
    id: str(c.node_id) ?? String(num(c.id) ?? ''),
    databaseId: num(c.id),
    author: str(obj(c.user).login),
    avatarUrl: str(obj(c.user).avatar_url),
    body: str(c.body) ?? '',
    createdAt: time(c.created_at),
    url: str(c.html_url),
    diffHunk: str(c.diff_hunk),
  };
}

/** A REST issue comment → `PrIssueComment`. */
export function restIssueComment(raw: unknown): PrIssueComment {
  const c = obj(raw);
  return { id: str(c.node_id) ?? String(num(c.id) ?? ''), databaseId: num(c.id), author: str(obj(c.user).login), avatarUrl: str(obj(c.user).avatar_url), body: str(c.body) ?? '', createdAt: time(c.created_at), url: str(c.html_url) };
}

/** A PR's reviews and its open review threads, as review triage reads them (`PrGithub.reviews`). */
export interface PrReviewSet {
  author: string | null;
  headSha: string | null;
  reviewDecision: string | null;
  reviews: (PrReview & { commit: string | null })[];
  /** Unresolved threads, each with its first comment and the review it was written in. */
  threads: { id: string; path: string; line: number | null; outdated: boolean; author: string | null; body: string; reviewId: number | null }[];
}

/** The `REVIEWS_QUERY` answer → `PrReviewSet`. Null when there is no such PR. */
export function toReviewSet(data: unknown): PrReviewSet | null {
  const pr = obj(obj(obj(data).repository).pullRequest);
  if (!Object.keys(pr).length) return null;
  return {
    author: login(pr.author),
    headSha: str(pr.headRefOid),
    reviewDecision: str(pr.reviewDecision),
    reviews: nodes(pr.reviews).map((r) => ({ ...toPrReview(r), commit: str(obj(r.commit).oid) })),
    threads: nodes(pr.reviewThreads)
      .filter((t) => t.isResolved !== true)
      .map((t) => {
        const c = nodes(t.comments)[0] ?? {};
        return {
          id: str(t.id) ?? '',
          path: str(t.path) ?? '',
          line: num(t.line) ?? num(t.originalLine),
          outdated: t.isOutdated === true,
          author: login(c.author),
          body: str(c.body) ?? '',
          reviewId: num(obj(c.pullRequestReview).databaseId),
        };
      }),
  };
}

/** A REST review → `PrReview`. */
export function restReview(raw: unknown): PrReview {
  const r = obj(raw);
  return {
    id: str(r.node_id) ?? String(num(r.id) ?? ''),
    databaseId: num(r.id),
    author: str(obj(r.user).login),
    avatarUrl: str(obj(r.user).avatar_url),
    state: REVIEW_STATES.includes(r.state as PrReviewState) ? (r.state as PrReviewState) : 'COMMENTED',
    body: str(r.body) ?? '',
    submittedAt: time(r.submitted_at),
    url: str(r.html_url),
  };
}

/** A line comment as REST takes it (`side` defaults to RIGHT; a range carries `start_line`/`start_side`). */
export function restLineComment(c: PrLineComment): J {
  const out: J = { path: c.path, line: c.line, side: c.side ?? 'RIGHT', body: c.body };
  if (c.startLine !== undefined && c.startLine !== c.line) {
    out.start_line = c.startLine;
    out.start_side = c.startSide ?? c.side ?? 'RIGHT';
  }
  return out;
}

/** GitHub's own words from an error answer (`message`, then each `errors[].message`), one line. */
export function githubMessage(body: unknown): string {
  const b = obj(body);
  const parts = [str(b.message), ...(Array.isArray(b.errors) ? b.errors.map((e) => (typeof e === 'string' ? e : str(obj(e).message))) : [])].filter((x): x is string => !!x);
  return parts.join(': ').slice(0, 600) || 'GitHub refused it.';
}

// ---- I/O ---------------------------------------------------------------------------------------

export interface PrGithubDeps {
  run?: GhRunner;
  now?: () => number;
}

interface FilesEntry {
  at: number;
  files: PrFile[];
  truncated: boolean;
}

/** Where a PR is: `owner/name` already checked (`parseFullName`) and its number. */
export interface PrRef {
  owner: string;
  name: string;
  number: number;
}

const key = (r: PrRef) => `${r.owner}/${r.name}#${r.number}`.toLowerCase();
const base = (r: PrRef) => `repos/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.name)}`;

/** Failed check runs whose annotations one `checkRunFacts` reads. */
const ANNOTATION_READS = 10;

export class PrGithub {
  private run: GhRunner;
  private now: () => number;
  private details = new Map<string, { at: number; detail: PullRequestDetail }>();
  private inflight = new Map<string, Promise<PullRequestDetail>>();
  private files = new Map<string, FilesEntry>();

  constructor(deps: PrGithubDeps = {}) {
    this.run = deps.run ?? defaultGhRunner;
    this.now = deps.now ?? Date.now;
  }

  /** `gh api -i` with `args` before the path: the parsed answer, or a `GithubError` when `gh` failed before GitHub answered. */
  private async api(apiPath: string, args: string[] = [], timeoutMs = READ_TIMEOUT_MS): Promise<{ http: GhHttp; stdout: string }> {
    const res = await this.run(['api', '-i', '--hostname', 'github.com', ...args, '--', apiPath], timeoutMs);
    const http = parseInclude(res.stdout);
    if (!http) throw ghFailure(res.stderr);
    return { http, stdout: res.stdout };
  }

  /** A write: `body` as a JSON file (`--input`), removed afterwards. */
  private async send(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', apiPath: string, body: unknown | null): Promise<GhHttp> {
    if (body === null) return (await this.api(apiPath, ['--method', method], WRITE_TIMEOUT_MS)).http;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shephrd-gh-'));
    const file = path.join(dir, 'body.json');
    try {
      await writeFile(file, JSON.stringify(body), { mode: 0o600 });
      return (await this.api(apiPath, ['--method', method, '--input', file], WRITE_TIMEOUT_MS)).http;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Throws `GithubError` with GitHub's words unless the answer is 2xx. */
  private ok(http: GhHttp, what: string): unknown {
    if (http.status >= 200 && http.status < 300) return http.body;
    const status = http.status === 404 ? 404 : http.status === 401 ? 401 : http.status === 403 ? 403 : http.status === 409 || http.status === 405 ? 409 : http.status === 422 ? 422 : 502;
    throw new GithubError(status, `${what}: ${githubMessage(http.body)}`);
  }

  /** A GraphQL call; GraphQL errors (200 with `errors`) throw like a REST refusal. */
  private async graphql(body: { query: string; variables: J }, what: string, write: boolean): Promise<J> {
    const http = write ? await this.send('POST', 'graphql', body) : (await this.graphqlRead(body)).http;
    const out = obj(this.ok(http, what));
    const errors = Array.isArray(out.errors) ? out.errors.map(obj) : [];
    if (errors.length) {
      const notFound = errors.some((e) => e.type === 'NOT_FOUND');
      throw new GithubError(notFound ? 404 : errors.some((e) => e.type === 'FORBIDDEN') ? 403 : 422, `${what}: ${errors.map((e) => str(e.message) ?? '').join('; ').slice(0, 600)}`);
    }
    return obj(out.data);
  }

  private graphqlRead(body: { query: string; variables: J }) {
    // A read sends its query as fields: owner and name are checked names, number an integer.
    const fields = Object.entries(body.variables).flatMap(([k, v]) => (typeof v === 'number' ? ['-F', `${k}=${v}`] : ['-f', `${k}=${String(v)}`]));
    return this.api('graphql', ['-f', `query=${body.query}`, ...fields]);
  }

  /** Drop the cached detail (after a write); the head commit's files stay, they can't have changed. */
  forget(ref: PrRef) {
    this.details.delete(key(ref));
  }

  /** The cached detail, if any (for a write that needs the head commit or a patch). */
  cached(ref: PrRef): PullRequestDetail | null {
    return this.details.get(key(ref))?.detail ?? null;
  }

  /** The PR in full, at most `DETAIL_TTL_MS` old unless `fresh`. */
  /** Reviews and open threads only: one small GraphQL read, no files (review triage). Null when there is no such PR. */
  async reviews(ref: PrRef): Promise<PrReviewSet | null> {
    const data = await this.graphql({ query: REVIEWS_QUERY, variables: { owner: ref.owner, name: ref.name, number: ref.number } }, 'Couldn’t read the reviews', false);
    return toReviewSet(data);
  }

  async detail(ref: PrRef, fresh = false): Promise<PullRequestDetail> {
    const k = key(ref);
    const hit = this.details.get(k);
    if (!fresh && hit && this.now() - hit.at < DETAIL_TTL_MS) return hit.detail;
    const running = this.inflight.get(k);
    if (running) return running;
    const read = this.readDetail(ref).finally(() => this.inflight.delete(k));
    this.inflight.set(k, read);
    return read;
  }

  private async readDetail(ref: PrRef): Promise<PullRequestDetail> {
    const data = await this.graphql({ query: QUERY, variables: { owner: ref.owner, name: ref.name, number: ref.number } }, 'Couldn’t read the PR', false);
    const pr = obj(obj(data.repository).pullRequest);
    if (num(pr.number) === null) throw new GithubError(404, `No PR #${ref.number} in ${ref.owner}/${ref.name}.`);
    const sha = str(pr.headRefOid) ?? '';
    const files = await this.readFiles(ref, sha, num(pr.changedFiles));
    const detail = toDetail(data, files, this.now());
    if (!detail) throw new GithubError(404, `No PR #${ref.number} in ${ref.owner}/${ref.name}.`);
    this.details.set(key(ref), { at: this.now(), detail });
    return detail;
  }

  /** REST `pulls/{n}/files`, 100 a page, cached by head commit. */
  private async readFiles(ref: PrRef, sha: string, expected: number | null): Promise<FilesEntry> {
    const fk = `${key(ref)}@${sha}`;
    const hit = this.files.get(fk);
    if (hit && this.now() - hit.at < FILES_TTL_MS) return hit;
    const files: PrFile[] = [];
    let truncated = false;
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const { http } = await this.api(`${base(ref)}/pulls/${ref.number}/files?per_page=100&page=${page}`);
      const list = this.ok(http, 'Couldn’t read the PR’s files');
      const arr = Array.isArray(list) ? list : [];
      for (const f of arr) {
        const file = toPrFile(f);
        if (file) files.push(file);
      }
      if (arr.length < 100 || (expected !== null && files.length >= expected)) break;
      truncated = page === MAX_FILE_PAGES;
    }
    if (expected !== null && files.length < expected) truncated = true;
    const entry = { at: this.now(), files, truncated };
    for (const [k2, v] of this.files) if (this.now() - v.at >= FILES_TTL_MS) this.files.delete(k2);
    this.files.set(fk, entry);
    return entry;
  }

  /** The whole unified diff, or `tooLarge` when GitHub won't make one (406 `too_large`). */
  async diff(ref: PrRef): Promise<{ diff: string; tooLarge: false } | { tooLarge: true; message: string }> {
    const { http, stdout } = await this.api(`${base(ref)}/pulls/${ref.number}`, ['-H', 'Accept: application/vnd.github.diff']);
    if (http.status === 406 || (http.status === 422 && /too.?large|exceeded/i.test(githubMessage(http.body)))) {
      return { tooLarge: true, message: githubMessage(http.body) };
    }
    this.ok(http, 'Couldn’t read the diff');
    // The body as GitHub sent it (parseInclude normalises line endings; a diff keeps its CRs).
    const m = /\r?\n\r?\n/.exec(stdout);
    return { diff: m ? stdout.slice(m.index + m[0].length) : '', tooLarge: false };
  }

  // ---- Writes ------------------------------------------------------------------------------------

  async comment(ref: PrRef, body: string): Promise<PrIssueComment> {
    const out = this.ok(await this.send('POST', `${base(ref)}/issues/${ref.number}/comments`, { body }), 'GitHub didn’t take the comment');
    this.forget(ref);
    return restIssueComment(out);
  }

  async inlineComment(ref: PrRef, c: PrLineComment, commitId: string): Promise<PrThreadComment & { diffHunk: string | null }> {
    const out = this.ok(await this.send('POST', `${base(ref)}/pulls/${ref.number}/comments`, { ...restLineComment(c), commit_id: commitId }), 'GitHub didn’t take the line comment');
    this.forget(ref);
    return restReviewComment(out);
  }

  async reply(ref: PrRef, commentId: number, body: string): Promise<PrThreadComment & { diffHunk: string | null }> {
    const out = this.ok(await this.send('POST', `${base(ref)}/pulls/${ref.number}/comments/${commentId}/replies`, { body }), 'GitHub didn’t take the reply');
    this.forget(ref);
    return restReviewComment(out);
  }

  async review(ref: PrRef, event: PrReviewEvent, body: string, comments: readonly PrLineComment[], commitId: string): Promise<PrReview> {
    const payload: J = { event, commit_id: commitId, comments: comments.map(restLineComment) };
    if (body) payload.body = body;
    const out = this.ok(await this.send('POST', `${base(ref)}/pulls/${ref.number}/reviews`, payload), 'GitHub didn’t take the review');
    this.forget(ref);
    return restReview(out);
  }

  async setResolved(ref: PrRef, threadId: string, resolved: boolean): Promise<PrThreadState> {
    const data = await this.graphql({ query: resolved ? RESOLVE : UNRESOLVE, variables: { id: threadId } }, resolved ? 'Couldn’t resolve the thread' : 'Couldn’t unresolve the thread', true);
    this.forget(ref);
    const t = obj(obj(data[resolved ? 'resolveReviewThread' : 'unresolveReviewThread']).thread);
    return { id: str(t.id) ?? threadId, isResolved: t.isResolved === true };
  }

  /**
   * Merge with `method`, only if the head is still `sha` (GitHub answers 409 otherwise). `deleteBranch` then deletes the
   * head branch, never a fork's; its failure is reported, the merge stands.
   */
  async merge(ref: PrRef, method: PrMergeMethod, sha: string, deleteBranch: { headRef: string } | null): Promise<PrMergeResult> {
    const out = obj(this.ok(await this.send('PUT', `${base(ref)}/pulls/${ref.number}/merge`, { merge_method: method, sha }), 'GitHub didn’t merge it'));
    this.forget(ref);
    const result: PrMergeResult = { merged: out.merged === true, sha: str(out.sha), message: str(out.message) ?? '', branchDeleted: false, branchError: null };
    if (result.merged && deleteBranch) {
      const ref2 = deleteBranch.headRef.split('/').map(encodeURIComponent).join('/');
      try {
        const http = await this.send('DELETE', `${base(ref)}/git/refs/heads/${ref2}`, null);
        if (http.status >= 200 && http.status < 300) result.branchDeleted = true;
        else result.branchError = githubMessage(http.body);
      } catch (err) {
        result.branchError = (err as Error).message;
      }
    }
    return result;
  }
  // ---- The PR row actions (workspace-agent/pr-actions.ts). Each is your click on a row, checked there first. ----

  /** Close the PR (REST `PATCH pulls/{n}`, `state: closed`) after posting `comment` on it. The branch is never deleted. */
  async close(ref: PrRef, comment: string): Promise<void> {
    if (comment) this.ok(await this.send('POST', `${base(ref)}/issues/${ref.number}/comments`, { body: comment }), 'GitHub didn’t take the comment');
    this.ok(await this.send('PATCH', `${base(ref)}/pulls/${ref.number}`, { state: 'closed' }), 'GitHub didn’t close it');
    this.forget(ref);
  }

  /** Bring the base into the PR's branch on GitHub (REST `PUT pulls/{n}/update-branch`), only if the head is still `sha`. */
  async updateBranch(ref: PrRef, sha: string | null): Promise<string> {
    const out = obj(this.ok(await this.send('PUT', `${base(ref)}/pulls/${ref.number}/update-branch`, sha ? { expected_head_sha: sha } : {}), 'GitHub didn’t update the branch'));
    this.forget(ref);
    return str(out.message) ?? 'Updating the branch.';
  }

  /** Mark a draft ready for review (GraphQL `markPullRequestReadyForReview`; REST has no write for it). */
  async markReady(ref: PrRef): Promise<void> {
    const data = await this.graphql({ query: PR_NODE_ID, variables: { owner: ref.owner, name: ref.name, number: ref.number } }, 'Couldn’t read the PR', false);
    const id = str(obj(obj(data.repository).pullRequest).id);
    if (!id) throw new GithubError(404, 'GitHub has no such PR.');
    await this.graphql({ query: MARK_READY, variables: { id } }, 'Couldn’t mark it ready', true);
    this.forget(ref);
  }

  /**
   * The check runs of the head commit `sha` (REST `GET commits/{sha}/check-runs`), each with the messages of its
   * annotations when it did not succeed (`GET check-runs/{id}/annotations`, at most `ANNOTATION_READS` of them): what
   * tells "the job was never started" (billing, no runner) from a check that ran and failed.
   */
  async checkRunFacts(ref: PrRef, sha: string): Promise<{ name: string; status: string; conclusion: string | null; annotations: string[]; app: string | null; steps: number | null }[]> {
    const { http } = await this.api(`${base(ref)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`);
    const body = obj(this.ok(http, 'Couldn’t read the check runs'));
    const runs = Array.isArray(body.check_runs) ? body.check_runs.map(obj) : [];
    const out: { name: string; status: string; conclusion: string | null; annotations: string[]; app: string | null; steps: number | null }[] = [];
    let reads = 0;
    for (const r of runs) {
      const conclusion = str(r.conclusion);
      const fact = { name: str(r.name) ?? '', status: str(r.status) ?? '', conclusion, annotations: [] as string[], app: str(obj(r.app).slug) ?? '', steps: null as number | null };
      const bad = conclusion !== null && !['success', 'neutral', 'skipped'].includes(conclusion);
      if (bad && fact.app === 'github-actions' && typeof r.id === 'number' && reads < ANNOTATION_READS) {
        reads += 1;
        // A job's check-run id is its job id: how many of its steps executed (0: GitHub never started it).
        if (conclusion !== 'startup_failure') {
          const j = await this.api(`${base(ref)}/actions/jobs/${r.id}`).catch(() => null);
          const steps = j && j.http.status >= 200 && j.http.status < 300 ? obj(j.http.body).steps : null;
          if (Array.isArray(steps)) fact.steps = steps.map(obj).filter((x) => str(x.status) !== 'queued' && str(x.conclusion) !== 'skipped' && str(x.conclusion) !== null).length;
        }
        const a = await this.api(`${base(ref)}/check-runs/${r.id}/annotations?per_page=20`).catch(() => null);
        const list = a && a.http.status >= 200 && a.http.status < 300 && Array.isArray(a.http.body) ? a.http.body.map(obj) : [];
        fact.annotations = list.flatMap((x) => str(x.message) ?? []);
      }
      out.push(fact);
    }
    return out;
  }

  /**
   * Re-run the failed jobs of every failed GitHub Actions run on the head commit `sha` (REST
   * `POST actions/runs/{id}/rerun-failed-jobs`). Returns how many runs were started again; 0 when none had failed.
   */
  async rerunFailed(ref: PrRef, sha: string): Promise<number> {
    const { http } = await this.api(`${base(ref)}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=50`);
    const body = obj(this.ok(http, 'Couldn’t read the checks’ runs'));
    const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs.map(obj) : [];
    const failed = runs.filter((r) => r.status === 'completed' && ['failure', 'timed_out', 'cancelled'].includes(String(r.conclusion)));
    let n = 0;
    for (const r of failed) {
      if (typeof r.id !== 'number') continue;
      this.ok(await this.send('POST', `${base(ref)}/actions/runs/${r.id}/rerun-failed-jobs`, null), 'GitHub didn’t re-run the checks');
      n += 1;
    }
    this.forget(ref);
    return n;
  }

}
