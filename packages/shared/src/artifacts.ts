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
}

export interface PublishArtifactResult {
  artifact: Artifact;
  replaced: boolean;
}
