/**
 * App releases (docs/API.md "App releases"): the newest GitHub Release of the Shephrd repo, as the server (which holds the
 * GitHub login) reads it for a Mac app that has none. Swift mirror: `mac/…/Models/Release.swift`. Never carries a token.
 */

export interface ReleaseAsset {
  id: number;
  name: string;
  size: number;
  /** The public `browser_download_url`. A private repo refuses it without a login: ask `GET /api/releases/assets/:id/url`. */
  url: string;
}

export interface ReleaseInfo {
  /** `v0.2.0`. */
  tag: string;
  /** `0.2.0`. */
  version: string;
  name: string;
  /** The release notes (Markdown). */
  notes: string;
  /** ISO 8601. */
  publishedAt: string | null;
  /** The release page. */
  url: string;
  assets: ReleaseAsset[];
}

/** `GET /api/releases/latest`: null when the repo has no release yet. */
export interface LatestRelease {
  release: ReleaseInfo | null;
}

/** `GET /api/releases/assets/:id/url`: a short-lived signed address of one asset of the newest release. Fetch it with no header. */
export interface ReleaseDownload {
  url: string;
  expiresInSeconds: number;
}
