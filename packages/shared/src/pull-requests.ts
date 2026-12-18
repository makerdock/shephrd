// The PR viewer's wire types (docs/API.md "PR viewer"): one PR read in full for the app's native viewer, the raw diff
// for its web renderer, and the review writes (comments, replies, reviews, resolve, merge). Every comment or review the
// user writes there is also delivered to the Session that owns the PR (`PrDelivery`). Swift mirrors in
// `mac/Sources/Shephrd/Models/Wire.swift` (`PullRequestDetail`, `Pr*`), which the iPhone compiles too.

/** `open`, `draft`, `merged`, `closed`: the same words as `SessionPr.state`. */
export type PrDetailState = 'open' | 'draft' | 'merged' | 'closed';

/** The side of a diff a line comment is on: `LEFT` the base (a removed line), `RIGHT` the head (an added or context line). */
export type PrDiffSide = 'LEFT' | 'RIGHT';

/** One check on the head commit, from GitHub's status check rollup (a check run or a commit status). */
export interface PrCheck {
  name: string;
  /** The workflow a check run belongs to (`CI`), when GitHub says; null for a commit status. */
  workflow: string | null;
  /** `queued`, `in_progress`, `waiting`, `pending`, `requested` or `completed`, lowercased from GitHub. */
  status: string;
  /** Once completed: `success`, `failure`, `neutral`, `cancelled`, `skipped`, `timed_out`, `action_required`, `stale`, `error`. Null while it runs. */
  conclusion: string | null;
  /** The check's page on GitHub (or the status's target URL). */
  url: string | null;
}

/** `added`, `removed`, `modified`, `renamed`, `copied`, `changed`, `unchanged` (GitHub's file status). */
export type PrFileStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged';

/** One changed file, from REST `pulls/{n}/files`. */
export interface PrFile {
  path: string;
  /** The old path of a renamed or copied file; null otherwise. */
  previousPath: string | null;
  status: PrFileStatus;
  additions: number;
  deletions: number;
  /** The unified-diff hunks (no `diff --git` header). Null for a binary file, or one too large for GitHub to inline. */
  patch: string | null;
  /** No patch and no line changes: a binary file (an image, an archive). */
  binary: boolean;
  /** No patch although lines changed: GitHub left the diff out as too large. Show "Open on GitHub". */
  tooLarge: boolean;
}

/** One comment in a review thread. */
export interface PrThreadComment {
  /** GraphQL node id. */
  id: string;
  /** REST id: what a reply (`/review-comments/:commentId/replies`) names. Null when GitHub gave none. */
  databaseId: number | null;
  author: string | null;
  avatarUrl: string | null;
  /** Markdown. */
  body: string;
  /** ms epoch. */
  createdAt: number | null;
  url: string | null;
}

/** A review thread on a file: line comments and their replies, with resolved and outdated state (GraphQL `reviewThreads`). */
export interface PrThread {
  /** GraphQL node id: what resolve / unresolve (`/threads/:threadId/…`) names. */
  id: string;
  path: string;
  /** The line on the current diff; null when the thread is outdated (the code under it changed). */
  line: number | null;
  /** The first line of a multi-line comment; null for a single line. */
  startLine: number | null;
  /** The line it was written on, which an outdated thread still has. */
  originalLine: number | null;
  side: PrDiffSide | null;
  isResolved: boolean;
  isOutdated: boolean;
  /** The hunk the first comment was written on (the diff up to its line), for an outdated thread or a quote. */
  diffHunk: string | null;
  /** The login that resolved it. */
  resolvedBy: string | null;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  viewerCanReply: boolean;
  /** Oldest first. */
  comments: PrThreadComment[];
  /** More comments than were read (the first 50). */
  commentsTruncated: boolean;
}

/** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING` (GitHub's review state). */
export type PrReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';

/** A submitted review: its verdict and summary. Its line comments are in `threads`. */
export interface PrReview {
  id: string;
  databaseId: number | null;
  author: string | null;
  avatarUrl: string | null;
  state: PrReviewState;
  body: string;
  /** ms epoch; null for a pending review. */
  submittedAt: number | null;
  url: string | null;
}

/** A conversation (issue) comment on the PR. */
export interface PrIssueComment {
  id: string;
  databaseId: number | null;
  author: string | null;
  avatarUrl: string | null;
  body: string;
  createdAt: number | null;
  url: string | null;
}

/** The Session that raised the PR, found as the Pull requests list finds it (ledger, plans, "Opened PR" records), or by its branch. */
export interface PrSessionLink {
  /** The live tab, or null when the Session is closed. */
  orchestratorId: string | null;
  name: string;
  requestId: string | null;
  /** Whether it is open now. A closed one is reopened to take a comment. */
  live: boolean;
  /** The closed record (`ClosedSession.id`) when it isn't live. */
  closedId: string | null;
}

/** Which lists were cut short: the viewer shows "Open on GitHub for the rest". */
export interface PrTruncated {
  files: boolean;
  threads: boolean;
  reviews: boolean;
  comments: boolean;
  checks: boolean;
}

/** `GET /workspaces/:id/pull-requests/:number?repo=`: one PR in full for the viewer. */
export interface PullRequestDetail {
  /** `owner/name` as GitHub writes it. */
  repo: string;
  number: number;
  url: string;
  title: string;
  /** Markdown. */
  body: string;
  state: PrDetailState;
  draft: boolean;
  author: string | null;
  authorAvatarUrl: string | null;
  baseRef: string;
  headRef: string;
  headSha: string;
  /** The head branch is in a fork. */
  crossRepository: boolean;
  /** null while GitHub is still computing it. */
  mergeable: boolean | null;
  /** GitHub's `mergeStateStatus`: `CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `UNSTABLE`, `HAS_HOOKS`, `DRAFT`, `UNKNOWN`. */
  mergeStateStatus: string | null;
  /** `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or null. */
  reviewDecision: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** ms epoch. */
  createdAt: number | null;
  updatedAt: number | null;
  mergedAt: number | null;
  closedAt: number | null;
  /** `success`, `failure`, `pending`, `error`, `expected`, or null with no checks: the rollup's overall state, lowercased. */
  checksState: string | null;
  checks: PrCheck[];
  files: PrFile[];
  /** Oldest first. */
  threads: PrThread[];
  /** Oldest first. */
  reviews: PrReview[];
  /** Oldest first. */
  comments: PrIssueComment[];
  session: PrSessionLink | null;
  truncated: PrTruncated;
  /** The `gh` login the server reads and writes as. */
  viewer: string | null;
  /** The login may merge here (write access, the PR open). null when unknown. */
  viewerCanMerge: boolean | null;
  /** When the server read it from GitHub (ms epoch). */
  readAt: number;
}

/**
 * `GET /workspaces/:id/pull-requests/:number/diff`: the whole unified diff is the response body itself (`text/x-diff`).
 * When GitHub won't produce it (over about 300 files or 20,000 lines) the answer is 413 with this body: render each
 * `PrFile.patch` from the detail instead.
 */
export interface PullRequestDiffTooLarge {
  error: 'too_large';
  message: string;
}

/** Where a comment the user wrote in the viewer was sent besides GitHub. */
export interface PrDelivery {
  /** `session`: the Session that owns the PR. `workspace-agent`: no Session owns it, so its Workspace agent was asked to start one. null: not sent (`sendToSession: false`, or it failed: `error`). */
  to: 'session' | 'workspace-agent' | null;
  orchestratorId: string | null;
  /** The Session was closed and was reopened to take it (the message waits until its agent is ready). */
  reopened: boolean;
  /** Why it couldn't be delivered. The GitHub write still stands. */
  error: string | null;
}

/** Every write's answer: what GitHub created, and where it was also delivered (null for resolve and merge, which deliver nothing). */
export interface PrWriteResult<T> {
  posted: T;
  delivered: PrDelivery | null;
  /** A review only: `comment` when GitHub can't take the verdict (your own PR), so it was posted as a plain comment. Absent on older servers: read as `review`. */
  postedAs?: 'review' | 'comment';
}

/** Shared by the comment-writing requests. `sendToSession: false` posts to GitHub only. */
export interface PrDeliverOption {
  sendToSession?: boolean;
}

/** `POST …/comments`: a conversation comment. → `PrWriteResult<PrIssueComment>`. */
export interface PrCommentRequest extends PrDeliverOption {
  body: string;
}

/** A line comment: on `line` (the last line of a range from `startLine`), on the `side` of the diff (default `RIGHT`). */
export interface PrLineComment {
  path: string;
  line: number;
  side?: PrDiffSide;
  startLine?: number;
  startSide?: PrDiffSide;
  body: string;
}

/** `POST …/review-comments`: one line comment, posted at once. `commitId` defaults to the head commit. → `PrWriteResult<PrThreadComment>`. */
export interface PrInlineCommentRequest extends PrLineComment, PrDeliverOption {
  commitId?: string;
}

/** `POST …/review-comments/:commentId/replies`: a reply in a thread (`commentId` is a comment's `databaseId`). → `PrWriteResult<PrThreadComment>`. */
export interface PrReplyRequest extends PrDeliverOption {
  body: string;
}

export type PrReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/** `POST …/reviews`: a review with its pending line comments in one go. → `PrWriteResult<PrReview>`. */
export interface PrReviewRequest extends PrDeliverOption {
  event: PrReviewEvent;
  /** Required for `REQUEST_CHANGES` and `COMMENT` unless there are `comments`. */
  body?: string;
  comments?: PrLineComment[];
  commitId?: string;
}

/** `POST …/threads/:threadId/resolve` and `/unresolve` → `PrWriteResult<PrThreadState>` (never delivered). */
export interface PrThreadState {
  id: string;
  isResolved: boolean;
}

export type PrMergeMethod = 'squash' | 'merge' | 'rebase';

/** `POST …/merge`. `expectedHeadSha` (default: the head the server last read) refuses a merge if the branch moved since. */
export interface PrMergeRequest {
  method: PrMergeMethod;
  deleteBranch?: boolean;
  expectedHeadSha?: string;
}

/** → `PrWriteResult<PrMergeResult>` (never delivered). */
export interface PrMergeResult {
  merged: boolean;
  sha: string | null;
  message: string;
  /** The head branch was deleted after the merge. False when not asked, a fork's, or GitHub refused (`branchError`). */
  branchDeleted: boolean;
  branchError: string | null;
}
