import type { RichSegment } from './rich-ui.ts';

/**
 * Plan artifacts: the documents Sessions write while planning (a `docs/plans/*.md`, a PRD, a design note, a brief),
 * registered with Shephrd so you can read, approve or send back each one from the Mac or the iPhone. The file lives in
 * git on the Session's branch; Shephrd keeps the registry row (status, history) and the last content it saw.
 * Routes: docs/API.md "Plan artifacts". Swift mirror: `mac/…/Models/Wire.swift`.
 */

export type ArtifactKind = 'plan' | 'prd' | 'design-note' | 'brief';

/**
 * Lifecycle: `draft` → `awaiting-approval` → `approved` | `changes-requested` | `rejected`, and `superseded` once a newer
 * artifact replaces it. A new commit of an `approved` artifact puts it back to `awaiting-approval`.
 */
export type ArtifactStatus = 'draft' | 'awaiting-approval' | 'approved' | 'changes-requested' | 'rejected' | 'superseded';

/** How it got into the registry: an agent's `publish_artifact`, or Shephrd noticing a `docs/plans/**\/*.md` in a Session's worktree. */
export type ArtifactSource = 'published' | 'detected';

/** What can be done to an artifact. `approve` and `request-changes` are the only two a paired phone may send. */
export type ArtifactAction = 'approve' | 'request-changes' | 'reject' | 'supersede' | 'reopen' | 'submit' | 'archive' | 'unarchive';

/** One entry in an artifact's history: a publish, a new version, or a review action, newest last. */
export interface ArtifactEvent {
  at: number;
  /** `published` / `updated` (new content) / `detected`, or the action taken. */
  action: ArtifactAction | 'published' | 'updated' | 'detected';
  by: 'user' | 'agent' | 'shephrd';
  /** The status after this event. */
  status: ArtifactStatus;
  comment?: string | null;
  commit?: string | null;
}

export interface Artifact {
  /** `art-` + 8 hex. Agents may write it in chat; the apps turn it into a chip. */
  id: string;
  workspaceId: string;
  /** The Project/Session tab that owns it (null when it was closed or never known). */
  orchestratorId: string | null;
  /** The owner's name when it was last seen, so a closed Session's artifact still says whose it is. */
  ownerName: string | null;
  /** The ledger request the Session served, when known. */
  requestId: string | null;
  title: string;
  kind: ArtifactKind;
  status: ArtifactStatus;
  source: ArtifactSource;
  /** One line, from the publisher or the document's first paragraph. */
  summary: string | null;
  branch: string | null;
  /** Repo-relative path, e.g. `docs/plans/cloud-agents.md`. */
  path: string;
  /** The commit the content was last read at; null while the file is only in the working tree. */
  commit: string | null;
  /** The artifact that replaced it (`superseded`). */
  supersededBy: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  history: ArtifactEvent[];
}

/** `GET /api/artifacts/:id`: the artifact and its markdown, read from git (commit, then branch tip), else the last copy Shephrd kept. */
export interface ArtifactContent {
  artifact: Artifact;
  markdown: string;
  /** Where the text came from: `commit`, `branch` (tip), `worktree` (uncommitted) or `snapshot` (the copy Shephrd kept). */
  from: 'commit' | 'branch' | 'worktree' | 'snapshot';
  /** The text as the chat renders it (markdown, ```ui blocks, tables upgraded), so the apps reuse their chat renderer. */
  rich?: RichSegment[];
}

/** Body of `POST /artifacts/:id/approve`, `/request-changes` (comment required) and `/action`. */
export interface ArtifactReviewRequest {
  comment?: string;
  /** `/action` only. */
  action?: ArtifactAction;
  /** `supersede`: the artifact that replaces it. */
  supersededBy?: string;
}

export interface ArtifactReviewResult {
  artifact: Artifact;
  /** Who was told: the owning Session, the Workspace agent (the Session is gone), or nobody (archive, reopen…). */
  delivered: 'session' | 'workspace-agent' | null;
}
