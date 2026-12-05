import { randomUUID } from 'node:crypto';
import type { Anomaly, AnomalyKind, DataSource, ProdWatchBudget, ProdWatchState, ServerEvent } from '@shephrd/shared';
import { redact } from '../redact.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import type { Signal, SourceAdapter } from './adapters/types.ts';
import {
  COOLDOWN_MS,
  SPIKE_FACTOR,
  addSamples,
  baselineRate,
  cardedToday,
  currentHourCount,
  DAY_MS,
  isLearning,
  isSpike,
  markSeen,
  readBaseline,
  repeatOf,
  type SourceBaseline,
} from './baseline.ts';
import { fingerprint } from './fingerprint.ts';
import {
  bumpBudget,
  getAnomalyByFingerprint,
  getSettings,
  listAnomalies,
  listSources,
  readBudget,
  recordScan,
  saveAnomaly,
  setSourceStatus,
} from './store.ts';

/**
 * The Prod watch scanner (docs/adr/0007-prod-watch.md): one 60 s tick, its own re-entrancy guard, one source at a time,
 * no model calls. For each due source it asks the adapter for signals, folds them into the source's baseline, and writes
 * `anomalies` rows.
 *
 * - Mode `off`: the tick does nothing. `detect-only` (the default): anomalies are recorded, nothing is sent and nothing is
 *   spawned. `on`: the same, then `onAdmitted` is called for each newly carded anomaly (the pipeline, T3).
 * - A source that keeps failing backs off exponentially and, after `ERROR_AFTER` failures in a row, goes to `error`
 *   status. Nothing is carded for a failing source.
 * - "Carded" means an anomaly took one of the Workspace's daily card slots (`cooldownUntil` is set). One that arrived
 *   over the cap is kept with no cooldown and counted for the digest.
 */

export const TICK_MS = 60_000;
export const ERROR_AFTER = 5;
const MAX_BACKOFF_MS = 60 * 60_000;
const SUMMARY_CHARS = 200;

export interface ScannerDeps {
  adapters: () => Promise<AdapterRegistry> | AdapterRegistry;
  now?: () => number;
  /** Anomaly id source; tests inject a counter so ids (and anything ordered by them) are deterministic. */
  newId?: () => string;
  /** Publishes the `prodwatch` SSE event. */
  emit?: (ev: ServerEvent) => void;
  /** Mode `on` only: a new (or reopened) anomaly took a card slot. */
  onAdmitted?: (a: Anomaly) => void;
  /** An anomaly went quiet for 24 h and was resolved (the pipeline takes its card off). */
  onResolved?: (a: Anomaly) => void;
  /** Creates the rows for sources that need no detection (the local journal). Called each tick unless the mode is `off`. */
  ensureSources?: (now: number) => void;
}

interface Health {
  failures: number;
  nextAt: number;
}

export class ProdWatchScanner {
  private readonly deps: ScannerDeps;
  private running = false;
  private lastTickAt: number | null = null;
  private registry: AdapterRegistry | null = null;
  private readonly health = new Map<string, Health>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: ScannerDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((err) => console.error('[prodwatch] tick failed:', (err as Error).message)), TICK_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** What `GET /prodwatch` and the SSE event carry. */
  state(): ProdWatchState {
    const budget: ProdWatchBudget = readBudget(this.now());
    return { budget, sources: listSources(), anomalies: listAnomalies({ openOnly: true }), lastTickAt: this.lastTickAt };
  }

  private publish() {
    this.deps.emit?.({ type: 'prodwatch', state: this.state() });
  }

  /** One pass over the due sources. Returns once they are all scanned; a tick that finds one running does nothing. */
  async tick(now: number = this.now()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const settings = getSettings();
      if (settings.mode === 'off') return;
      this.deps.ensureSources?.(now);
      this.registry ??= await this.deps.adapters();
      this.lastTickAt = now;
      let changed = false;
      for (const source of listSources()) {
        if (source.status !== 'connected' && source.status !== 'error') continue;
        const adapter = this.registry.get(source.kind);
        if (!adapter || !this.due(source, adapter, now)) continue;
        if (adapter.external && readBudget(now).sourceCalls >= settings.caps.sourceCallsPerDay) continue;
        if (await this.scanOne(source, adapter, now, settings.mode === 'on', settings.caps.cardsPerWorkspacePerDay)) changed = true;
      }
      if (changed) this.publish();
    } finally {
      this.running = false;
    }
  }

  private due(source: DataSource, adapter: SourceAdapter, now: number): boolean {
    if (now < (this.health.get(source.id)?.nextAt ?? 0)) return false;
    return source.lastScanAt === null || now >= source.lastScanAt + Math.max(source.cadenceMs, adapter.minIntervalMs);
  }

  /** Scans one source. True when something a client shows changed (an anomaly, or the source's status). */
  private async scanOne(source: DataSource, adapter: SourceAdapter, now: number, live: boolean, cardCap: number): Promise<boolean> {
    if (adapter.external) bumpBudget('sourceCalls', 1, now);
    let result;
    try {
      result = await adapter.scan({ source, cursor: source.cursor, now });
    } catch (err) {
      return this.failed(source, adapter, now, err);
    }
    this.health.delete(source.id);
    const baseline = readBaseline(source.baseline, now);
    const changed = this.ingest(source, baseline, result.signals, result.errorCount, now, live, cardCap);
    recordScan(source.id, now, result.cursor, baseline);
    const recovered = source.status === 'error';
    if (recovered) setSourceStatus(source.id, 'connected', null);
    return changed || recovered;
  }

  private failed(source: DataSource, adapter: SourceAdapter, now: number, err: unknown): boolean {
    const failures = (this.health.get(source.id)?.failures ?? 0) + 1;
    const interval = Math.max(source.cadenceMs, adapter.minIntervalMs);
    this.health.set(source.id, { failures, nextAt: now + Math.min(MAX_BACKOFF_MS, interval * 2 ** failures) });
    if (failures < ERROR_AFTER || source.status === 'error') return false;
    // The one transition: no card, only the status and a redacted reason for Settings.
    setSourceStatus(source.id, 'error', redact((err as Error).message ?? String(err)).slice(0, 300));
    return true;
  }

  private ingest(source: DataSource, b: SourceBaseline, signals: Signal[], errorCount: number, now: number, live: boolean, cardCap: number): boolean {
    let changed = false;
    const learning = isLearning(b, now);
    addSamples(b, now, errorCount);

    const all: { fp: string; sig: Signal }[] = [];
    for (const s of signals) all.push({ fp: fingerprint(source.kind, s.kind, s.signature), sig: s });
    const hourCount = currentHourCount(b, now);
    if (!learning && isSpike({ hourCount, baseline: baselineRate(b, now), scanSample: errorCount })) {
      const sig: Signal = {
        kind: 'error-spike',
        signature: 'error-rate',
        severity: 'high',
        count: hourCount,
        evidence: [`${hourCount} errors this hour; the 7-day baseline is ${baselineRate(b, now).toFixed(1)} an hour (spike at ${SPIKE_FACTOR}× or more)`],
      };
      // Show what is erroring, redacted, next to the rate.
      for (const s of signals.slice(0, 2)) sig.evidence.push(...s.evidence.slice(0, 1));
      all.push({ fp: fingerprint(source.kind, sig.kind, sig.signature), sig });
    }

    for (const { fp, sig } of all) {
      const existing = getAnomalyByFingerprint(source.id, fp);
      if (!existing) {
        const known = b.seen.includes(fp);
        markSeen(b, fp);
        if (known) continue;
        // Learning: only a brand-new crash group (or a failed deploy) may become an anomaly; the rest is learned as normal.
        if (learning && sig.kind !== 'failed-deploy' && !sig.crash) continue;
        this.create(source, b, fp, sig, now, live, cardCap);
        changed = true;
        continue;
      }
      markSeen(b, fp);
      const repeat = repeatOf(existing, now, sig.count, b.carded[fp]);
      const next: Anomaly = { ...existing, lastSeen: now, count: existing.count + sig.count };
      if (repeat === 'reopen') {
        Object.assign(next, { state: 'open', requestId: null, prUrl: null, issueUrl: null, cardId: null, cooldownUntil: null, evidenceRedacted: cleanEvidence(sig.evidence) });
      }
      if (repeat !== 'bump') this.admit(next, b, fp, sig.count, now, live, cardCap);
      saveAnomaly(next);
      changed = true;
    }

    // Gone for 24 h: resolved. (If it comes back past its cooldown it reopens as a regression.)
    for (const a of listAnomalies({ workspaceId: source.workspaceId, openOnly: true })) {
      if (a.sourceId === source.id && now - a.lastSeen >= DAY_MS) {
        const done: Anomaly = { ...a, state: 'resolved' };
        saveAnomaly(done);
        this.deps.onResolved?.(done);
        changed = true;
      }
    }
    return changed;
  }

  private create(source: DataSource, b: SourceBaseline, fp: string, sig: Signal, now: number, live: boolean, cardCap: number) {
    const a: Anomaly = {
      id: this.deps.newId ? this.deps.newId() : `an-${randomUUID().slice(0, 8)}`,
      workspaceId: source.workspaceId,
      sourceId: source.id,
      fingerprint: fp,
      kind: sig.kind,
      severity: sig.severity,
      firstSeen: now,
      lastSeen: now,
      count: sig.count,
      state: 'open',
      cooldownUntil: null,
      requestId: null,
      prUrl: null,
      issueUrl: null,
      cardId: null,
      summary: summarise(source, sig),
      evidenceRedacted: cleanEvidence(sig.evidence),
    };
    this.admit(a, b, fp, sig.count, now, live, cardCap);
    saveAnomaly(a);
  }

  /** Takes a card slot if the Workspace has one left today (sets the cooldown); otherwise leaves it uncarded for the digest. */
  private admit(a: Anomaly, b: SourceBaseline, fp: string, rate: number, now: number, live: boolean, cardCap: number) {
    if (cardedToday(listAnomalies({ workspaceId: a.workspaceId }), a.workspaceId, now) >= cardCap) return;
    a.cooldownUntil = now + COOLDOWN_MS;
    b.carded[fp] = rate;
    bumpBudget('cards', 1, now);
    if (live) this.deps.onAdmitted?.(a);
  }
}

const cleanEvidence = (lines: readonly string[]): string[] => lines.slice(0, 5).map((l) => redact(l).slice(0, 400));

const KIND_TITLE: Record<AnomalyKind, string> = {
  'new-error-group': 'New error',
  'error-spike': 'Error spike',
  'crash-free-drop': 'Crash-free rate drop',
  'latency-regression': 'Latency regression',
  'failed-deploy': 'Failed deploy',
  'volume-drop': 'Event volume drop',
};

function summarise(source: DataSource, sig: Signal): string {
  const first = (sig.evidence[0] ?? sig.signature).split('\n')[0] ?? '';
  return redact(`${KIND_TITLE[sig.kind]} in ${source.kind}: ${first}`).slice(0, SUMMARY_CHARS);
}
