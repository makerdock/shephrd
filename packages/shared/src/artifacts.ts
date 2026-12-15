import type { PlanStatus } from './shephrd.ts';

/**
 * HTML artifacts: self-contained pages an agent publishes (a rich report, a visual plan, a comparison, a mockup, a
 * dashboard) so you can open them in the in-app browser on the Mac or the iPhone. Shephrd copies what the agent wrote into
 * its own data dir (`<dataDir>/artifacts/<workspaceId>/<id>/`), so an artifact outlives the Session's worktree.
 * Markdown is rendered to HTML on publish. Routes: docs/API.md "Artifacts". Swift mirror: `mac/…/Models/Wire.swift`.
 */

/** What the page is, as the publisher said. Only a label: every kind renders the same way. */
export type ArtifactKind = 'report' | 'plan' | 'mockup' | 'dashboard' | 'comparison' | 'other';

/** What the agent handed over: an HTML page (or a folder with an `index.html`), or Markdown Shephrd rendered. */
export type ArtifactFormat = 'html' | 'markdown';

export interface Artifact {
  /** `art-` + 12 hex. Agents write it in chat; the apps turn it into a chip that opens the viewer. */
  id: string;
  workspaceId: string;
  /** The Project tab that published it; null for the Workspace agent or once unknown. */
  orchestratorId: string | null;
  /** Who published it, by name when it was published (`Workspace agent`, a Project's name). */
  ownerName: string | null;
  title: string;
  kind: ArtifactKind;
  format: ArtifactFormat;
  /** One line from the publisher, or null. */
  summary: string | null;
  /** Number of files served (1 for a single page). */
  files: number;
  /** Total bytes stored. */
  bytes: number;
  /** Bumped every time the same id is published again. */
  version: number;
  createdAt: number;
  updatedAt: number;
  /** Where the page is served, relative to the API origin: `/api/artifacts/<id>/`. */
  path: string;
  /** Quick actions the publisher supplied for this version (absent when it gave none; the server then generates some). */
  suggestedActions?: ArtifactAction[];
}

/**
 * A quick action on an artifact: a button in the viewer's bar that sends `prompt` to the agent that owns the artifact
 * (its Session, or the Workspace agent when there is none). Label: a few words ("Ask to split T3"). Prompt: what the
 * agent is asked to do, in the user's voice.
 */
export interface ArtifactAction {
  label: string;
  prompt: string;
}

/** Where an artifact's actions came from: its publisher, a cheap model run over its text, or none (no model, or it failed). */
export type ArtifactActionsSource = 'publisher' | 'generated' | 'none';

/** `GET /artifact-actions/:id`: the quick actions for the artifact's current version (2–4, or none). */
export interface ArtifactActions {
  artifactId: string;
  version: number;
  source: ArtifactActionsSource;
  actions: ArtifactAction[];
}

/** `POST /artifact-actions/:id`: run action `index` of version `version` (409 when the artifact has moved on). */
export interface RunArtifactActionRequest {
  index: number;
  version: number;
}

export interface RunArtifactActionResult {
  ok: true;
  /** `session`: typed into the publishing Session's lead pane; `workspace-agent`: sent to the Workspace agent. */
  sentTo: 'session' | 'workspace-agent';
  /** The Session's tab id, or null for the Workspace agent. */
  orchestratorId: string | null;
  /** Who got it, for the app's toast. */
  name: string;
}

/** `POST /api/mcp/artifacts` (the shephrd plugin's `publish_artifact`). Exactly one of `path` and `content`. */
export interface PublishArtifactRequest {
  /** An `.html`/`.htm` or `.md` file, or a folder holding `index.html`, inside the agent's checkout. */
  path?: string;
  /** The page itself, as HTML or Markdown (see `format`). */
  content?: string;
  /** Default: from the file extension, else sniffed from `content`. */
  format?: ArtifactFormat;
  title: string;
  kind?: ArtifactKind;
  summary?: string;
  /** Republish over an existing artifact of yours (same id, `version` + 1). */
  id?: string;
  /** The agent's working directory, so a relative `path` resolves where the agent is (the plugin sends it). */
  cwd?: string;
  /** 2–4 quick actions for the viewer's bar, specific to this artifact. Omit them and the server suggests some. */
  suggestedActions?: ArtifactAction[];
}

export interface PublishArtifactResult {
  artifact: Artifact;
  replaced: boolean;
}

/** The bridge's limits, one place for the server, the page and the Swift mirror (`ArtifactBridge`). */
export const ARTIFACT_DECISION_LIMITS = { note: 4000, answers: 40, text: 2000 } as const;

/** What a plan page can decide from inside the app: only these two travel through the bridge. */
export type ArtifactDecisionChoice = 'approve' | 'request-changes';

/** One answered (or open) question of the page's Needs-you band; folded into the decision's note. */
export interface ArtifactDecisionAnswer {
  id: string;
  question: string;
  answer: string;
}

/** `POST /artifacts/:id/decision`: decide the plan this artifact is, as the chat card's buttons would. */
export interface ArtifactDecisionRequest {
  choice: ArtifactDecisionChoice;
  /** The artifact version the host opened; 409 when it isn't the current one (republished since). */
  version: number;
  /** The plan and delivery the user confirmed, as the host read them (`ArtifactDecisionState`) for the prompt, never from the page; 409 when either changed since. */
  planId: string;
  deliveredAt: number;
  /** Required for `request-changes`. */
  note?: string | null;
  answers?: ArtifactDecisionAnswer[];
}

/** `GET /artifacts/:id/decision`: what the host tells the page (`shephrd:context`). `decidable` is true only while the delivered plan waits for a decision. */
export interface ArtifactDecisionState {
  planId: string;
  requestId: string;
  title: string;
  status: PlanStatus;
  decidable: boolean;
  /** When the plan was last delivered (`OutcomeDelivery.deliveredAt`, ms); the host sends it back with the decision. Null before a delivery. */
  deliveredAt: number | null;
}

/** `POST /artifacts/:id/decision` → the plan's status after the decision. */
export interface ArtifactDecisionResult {
  ok: true;
  status: PlanStatus;
}
