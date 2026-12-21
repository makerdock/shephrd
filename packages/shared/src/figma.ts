/**
 * Figma integration, F1 (docs/plans/figma-integration): what the server says about the connection and what a pasted link
 * names. The token itself never appears in a type: it lives in the secrets registry (`figma` key) and is read only by
 * `server/src/figma/client.ts`. Routes: docs/API.md "Figma". Swift mirror: `mac/Sources/Shephrd/Models/FigmaWire.swift`.
 */

/** `unconfigured`: no token. `ok`: the last call worked. `invalid`: Figma refused the token. `limited`: Figma answered 429 and the server is waiting. `unknown`: a token is set and nothing has been called yet. */
export type FigmaState = 'unconfigured' | 'unknown' | 'ok' | 'invalid' | 'limited';

/** What Figma's 429 headers said (`X-Figma-Plan-Tier`, `X-Figma-Rate-Limit-Type`), kept as seen. Strings are capped and untrusted. */
export interface FigmaRateObserved {
  planTier: string | null;
  limitType: string | null;
  /** Epoch ms when the server may call Figma again; null when not limited. */
  limitedUntil: number | null;
  /** When the headers were last seen. */
  observedAt: number;
}

/** `GET /figma/status`. */
export interface FigmaStatus {
  configured: boolean;
  /** The last 4 characters of the token, like Settings → Keys & secrets. */
  hint: string | null;
  state: FigmaState;
  /** The account the token belongs to, when `/v1/me` answered. */
  user: { handle: string; email: string | null } | null;
  rate: FigmaRateObserved | null;
  /** The last problem, redacted and one line; null when the last call worked. */
  lastError: string | null;
  checkedAt: number | null;
}

/** What a figma.com link names. `fileKey` is the branch's key when the link points into a branch. */
export interface FigmaLink {
  fileKey: string;
  /** `1:2` form (the URL has `1-2`), or null for the whole file. */
  nodeId: string | null;
  kind: 'design' | 'file' | 'proto' | 'board';
  /** The title slug from the URL, decoded and capped at 140 characters. Untrusted text. */
  name: string | null;
}

/** `POST /figma/parse-link` `{url}`. */
export interface ParseFigmaLinkRequest {
  url: string;
}

// ---- Files and import (F2) ------------------------------------------------------------------------------------------

/** One page of a linked Figma file. `canvasId` is set once the page has been imported (it is then a canvas with a Figma `source`). */
export interface FigmaPageRef {
  id: string;
  name: string;
  canvasId: string | null;
  /** From the last import of the page; null before it. */
  nodeCount: number | null;
  /** The last import hit the Figma node cap (`CANVAS_FIGMA_LIMITS.nodes`) and left the rest out. */
  truncated: boolean;
  /** The Figma file `version` the page was imported at, null before. */
  importedVersion: string | null;
  /** sha256 of Figma's page JSON at the last import or check: an update re-imports only when it changed. */
  contentHash?: string | null;
  /** Figma no longer lists this page (the canvas stays). */
  removed?: boolean;
}

export interface FigmaComponentRef {
  id: string;
  name: string;
  description: string | null;
}

/** A Figma file linked to a Workspace. Everything is cached here; Figma is called only to link, import or (F3) update. All text is untrusted. */
export interface FigmaFile {
  key: string;
  workspaceId: string;
  name: string;
  /** The creator's Figma handle, when Figma says. */
  owner: string | null;
  editorType: string | null;
  /** Figma's `version` and last-modified time (epoch ms) at the last fetch. */
  version: string;
  lastModified: number | null;
  pages: FigmaPageRef[];
  /** Components from the file listing, capped at 500. */
  components: FigmaComponentRef[];
  linkedAt: number;
  fetchedAt: number;
  /** The Recent list sorts by this. */
  lastOpenedAt: number;
}

/** `POST /workspaces/:id/figma/files` `{url}`. */
export interface LinkFigmaFileRequest {
  url: string;
}

/** `POST /workspaces/:id/figma/files/:key/pages/:pageId/import`. */
export interface ImportFigmaPageResult {
  file: FigmaFile;
  canvas: import('./canvases.ts').CanvasSummary;
  /** Facts about what was imported, for the tester and the canary. */
  stats: { nodes: number; images: number; rasterized: number; unknownTypes: string[]; approximated: number };
  /** Things left out or approximated, one line each, capped. */
  warnings: string[];
  truncated: boolean;
}

/** `POST /workspaces/:id/figma/files/:key/update`: what one Update did to each page. */
export interface FigmaPageUpdate {
  id: string;
  name: string;
  /** `unchanged`: Figma's page is the same. `updated`: a new canvas version. `new`: a page that is not imported (nothing was fetched). `removed`: Figma dropped it. `conflict`: the canvas changed under the import twice. `skipped`: the rate limit stopped the update before it. `error`: one line in `error`. */
  result: 'unchanged' | 'updated' | 'new' | 'removed' | 'conflict' | 'skipped' | 'error';
  canvasId: string | null;
  nodeCount?: number;
  error?: string;
}

export interface UpdateFigmaFileResult {
  /** `up-to-date`: Figma's version is the one we have and every imported page is at it (one Figma call). `updated`: the pages were checked. `limited`: Figma's rate limit stopped it part way; `retryAfterSec` says when to try again. */
  status: 'up-to-date' | 'updated' | 'limited';
  file: FigmaFile;
  pages: FigmaPageUpdate[];
  retryAfterSec?: number;
  checkedAt: number;
}
