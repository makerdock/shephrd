/**
 * The public artifact host: a separate, opt-in listener that serves published artifacts behind one shared viewer
 * password, with Agentation on each page (docs/API.md "Public artifact host"). The Mac's Settings → Artifact host
 * reads and switches it through `/api/public-host` (localhost only: it shows the password).
 */

export interface PublicHostStatus {
  /** The setting: start the listener (and on the next server start). */
  enabled: boolean;
  /** The listener is bound and answering. */
  running: boolean;
  port: number;
  /** Where viewers open it, best first (`SHEPHRD_PUBLIC_HOST_URL`, the tailnet name, the tailnet address, localhost). */
  urls: string[];
  /** The one viewer password (made when none is set). Null until the host has been turned on once. */
  password: string | null;
  /** Why it isn't running although enabled (port taken, nothing to bind), else null. */
  error: string | null;
  /** Comments received in the last 24 hours. */
  commentsToday: number;
}

export interface PublicHostUpdate {
  enabled?: boolean;
  /** Make a new viewer password; every viewer must enter it again. */
  regeneratePassword?: boolean;
}

/** A comment a viewer left on a public artifact page, as stored and as `GET /api/public-host/comments` lists it. */
export interface ArtifactComment {
  /** `cmt-` + 12 hex. */
  id: string;
  artifactId: string;
  workspaceId: string;
  /** The artifact's version when it was written. */
  version: number;
  /** What the viewer typed when asked their name. */
  name: string;
  comment: string;
  /** Agentation's element label, e.g. `button "Approve"`. */
  element: string | null;
  /** The CSS-ish path to the element. */
  elementPath: string | null;
  selectedText: string | null;
  nearbyText: string | null;
  /** The page inside the artifact (`/index.html`, `/charts/q3.html`). */
  page: string | null;
  at: number;
  /** The Workspace agent was handed it as a `[report]`. */
  delivered: boolean;
}

/** One row of a Workspace's artifact list on the Mac (`GET /api/public-host/artifacts?workspace=`). */
export interface WorkspaceArtifactItem {
  artifact: import('./artifacts.ts').Artifact;
  /** Comments viewers left on the public host (0 when it has never been on). */
  commentCount: number;
  /** The entry page is gone from the artifact's folder: the viewer would 404. */
  missing: boolean;
  /** `<host url>/a/<id>` while the public host is running, else null. */
  publicUrl: string | null;
}

/** `GET /api/public-host/artifacts?workspace=<id>`: the Workspace's artifacts newest first, with what the public host adds. Localhost or a full-scope LAN token; never a phone. */
export interface WorkspaceArtifacts {
  /** The public host is bound and answering, so `publicUrl` is set on every item. */
  publicHostRunning: boolean;
  items: WorkspaceArtifactItem[];
}
