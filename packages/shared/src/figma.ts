/**
 * Figma integration, F1 (docs/plans/figma-integration): what the server says about the connection and what a pasted link
 * names. The token itself never appears in a type: it lives in the secrets registry (`figma` key) and is read only by
 * `server/src/figma/client.ts`. Routes: docs/API.md "Figma".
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
