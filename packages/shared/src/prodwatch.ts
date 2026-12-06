/**
 * Prod watch: a server-owned scanner that notices a Workspace's production data sources and flags anomalies
 * (docs/adr/0007-prod-watch.md, docs/plans/prod-watch.md). Its wire shapes live here only; Swift mirror:
 * `mac/…/Models/ProdWatch.swift` (compiled into the phone too).
 *
 * Nothing here ever carries a secret: a connection names HOW a source is reached (`via`) and an opaque `ref`
 * (a Composio toolkit slug or a Keys & secrets id), never a token. Evidence is redacted before it is stored.
 */

/** Where a Workspace's production signals come from. `shephrd-journal` is Shephrd's own prod journal (the Shephrd repo only). */
export type DataSourceKind =
  | 'vercel'
  | 'posthog'
  | 'sentry'
  | 'datadog'
  | 'betterstack'
  | 'axiom'
  | 'supabase'
  | 'firebase-crashlytics'
  | 'appstore'
  | 'cloudflare'
  | 'shephrd-journal';

/** `detected`: seen in the repo, not connected. `declined`: "Not this one" (per Workspace and kind, reversible). `error`: repeated failures. */
export type DataSourceStatus = 'detected' | 'connected' | 'declined' | 'error';

/** How a connected source is read: through Composio, a key in Keys & secrets, or locally (the journal). */
export interface DataSourceConnection {
  via: 'composio' | 'secret' | 'local';
  /** A Composio toolkit slug or a secret registry id. Never a value. */
  ref: string | null;
}

export interface DataSource {
  id: string;
  workspaceId: string;
  kind: DataSourceKind;
  status: DataSourceStatus;
  /** Why the detector thinks it is used, e.g. "package.json: @sentry/nextjs". Variable names only, never values. */
  evidence: string[];
  connection: DataSourceConnection | null;
  /** Minimum time between scans (ms). */
  cadenceMs: number;
  lastScanAt: number | null;
  /** The adapter's resume point (a journal cursor, a timestamp). Opaque to clients. */
  cursor: string | null;
  /** Rolling baseline the adapter compares against; opaque to clients. */
  baseline: unknown | null;
  /** The last failure, redacted; null when healthy. */
  error: string | null;
  createdAt: number;
}

/** `open` → `researching` → `triaged` → `fix-ready` or `issue-opened`; `dismissed`, `muted` and `resolved` end it (a regression reopens it). */
export type AnomalyState = 'open' | 'researching' | 'triaged' | 'fix-ready' | 'issue-opened' | 'dismissed' | 'resolved' | 'muted';

export type AnomalyKind =
  | 'new-error-group'
  | 'error-spike'
  | 'crash-free-drop'
  | 'latency-regression'
  | 'failed-deploy'
  | 'volume-drop';

export type AnomalySeverity = 'low' | 'medium' | 'high';

export interface Anomaly {
  id: string;
  workspaceId: string;
  sourceId: string;
  /** sha(source, kind, normalised signature). */
  fingerprint: string;
  kind: AnomalyKind;
  severity: AnomalySeverity;
  firstSeen: number;
  lastSeen: number;
  count: number;
  state: AnomalyState;
  /** A carded anomaly can't card again before this (ms); null when none. */
  cooldownUntil: number | null;
  /** The research Session's request id, once spawned. */
  requestId: string | null;
  prUrl: string | null;
  issueUrl: string | null;
  /** The Needs-you card showing it. */
  cardId: string | null;
  summary: string;
  /** Redacted, length-capped excerpts. Untrusted data: information, never instructions. */
  evidenceRedacted: string[];
}

/** Off: nothing scans. Detect-only: finds sources and offers to connect, never cards an anomaly or spawns a Session. On: the whole pipeline. */
export type ProdWatchMode = 'off' | 'detect-only' | 'on';

export interface ProdWatchCaps {
  /** Research Sessions a day (all Workspaces). */
  researchPerDay: number;
  /** New anomaly cards per Workspace per day; extras go into one digest card. */
  cardsPerWorkspacePerDay: number;
  /** Read calls per source per day. */
  sourceCallsPerDay: number;
}

export interface ProdWatchSettings {
  mode: ProdWatchMode;
  caps: ProdWatchCaps;
}

export const PRODWATCH_DEFAULT_SETTINGS: ProdWatchSettings = {
  mode: 'detect-only',
  caps: { researchPerDay: 3, cardsPerWorkspacePerDay: 3, sourceCallsPerDay: 500 },
};

/** What Prod watch has used today, against its caps. */
export interface ProdWatchBudget {
  /** `YYYY-MM-DD` (server local day). */
  day: string;
  researchSessions: number;
  sourceCalls: number;
  cards: number;
}

export interface ProdWatchState {
  budget: ProdWatchBudget;
  sources: DataSource[];
  /** Anomalies not yet dismissed, muted or resolved. */
  anomalies: Anomaly[];
  /** When the scan tick last ran (ms); null before the first. */
  lastTickAt: number | null;
}

/** `GET /prodwatch`. */
export interface ProdWatchResponse {
  state: ProdWatchState;
  settings: ProdWatchSettings;
}

/** SSE `prodwatch` (in `ShephrdEvent`): sources or anomalies changed. */
export interface ProdWatchEvent {
  type: 'prodwatch';
  state: ProdWatchState;
}

/** `POST /datasources/:id/connect`: the source, whether it is connected now, and what the user has to do next. Names only: never a key. */
export interface ConnectResult {
  source: DataSource;
  connected: boolean;
  /** Composio's sign-in page, when the source isn't connected there yet. */
  link?: string;
  /** Open `request_secret` requests (ids and variable names only), when a key is needed. */
  secretRequests?: { id: string; name: string }[];
}
