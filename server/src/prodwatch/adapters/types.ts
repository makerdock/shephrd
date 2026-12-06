import type { AnomalyKind, AnomalySeverity, DataSource, DataSourceKind } from '@shephrd/shared';

/**
 * A source adapter reads one kind of production signal and turns it into `Signal`s. Adapters are deterministic and call no
 * model. Each lives in its own `adapters/<name>.ts` and `export const adapter`s itself: the registry (registry.ts) loads
 * every file in this directory, so adding an adapter never touches a shared list.
 *
 * Everything an adapter returns is untrusted text from a log or an API: it must pass `redact()` and be length-capped
 * before it leaves the adapter (the scanner redacts again, and the store redacts every string it writes).
 */

/** One problem seen in a scan, grouped by what makes it the same problem (the adapter's normalised signature). */
export interface Signal {
  kind: AnomalyKind;
  /** The normalised signature (fingerprint.ts `signatureOf`); the scanner hashes it with the source and kind. */
  signature: string;
  severity: AnomalySeverity;
  /** How many events this signal stands for in this scan. */
  count: number;
  /** A new crash group or a failed deploy: allowed through the 24 h baseline-learning window. */
  crash?: boolean;
  /** Redacted, length-capped excerpts, a handful at most. */
  evidence: string[];
}

export interface ScanContext {
  source: DataSource;
  /** The adapter's resume point from the last scan; null on the first. */
  cursor: string | null;
  now: number;
}

export interface ScanResult {
  signals: Signal[];
  /** Where the next scan resumes; null keeps no cursor. */
  cursor: string | null;
  /** Every error event seen in this scan (grouped or not), for the hourly baseline and the spike test. */
  errorCount: number;
}

/** A research Session's read-only question to the source its anomaly came from (`prodwatch_query`). */
export interface AdapterQuery {
  source: DataSource;
  now: number;
  /** A case-insensitive text filter over the lines the source returns; absent: everything. */
  query?: string;
  /** How far back to read, in minutes (already clamped by the caller). */
  sinceMinutes: number;
  /** At most this many lines (already clamped). */
  limit: number;
}

export interface SourceAdapter {
  kind: DataSourceKind;
  /** Scan no more often than this, whatever the row's cadence says. */
  minIntervalMs: number;
  /** The cadence a new row gets. */
  defaultCadenceMs: number;
  /** True for adapters that call an external API (counted against the day's source-call cap). The local journal is not. */
  external: boolean;
  scan(ctx: ScanContext): Promise<ScanResult>;
  /**
   * Read-only log/trace lookup for research Sessions: returns plain text lines. The server redacts, caps and fences
   * whatever comes back, so an adapter only reads. An adapter with no `query` can't be searched by a Session. It must
   * never write to the provider, and it uses the server's own connection (`resolveConnection`): keys never leave it.
   */
  query?(q: AdapterQuery): Promise<string[]>;
}
