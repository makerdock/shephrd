import { randomUUID } from 'node:crypto';
import type { Orchestrator, Verdict, VerdictName } from '@shephrd/shared';
import { digestFacts, layaState } from './digest.ts';
import { decide } from './facts.ts';
import type { LayaRunner } from './laya.ts';
import { logCheck, logCorrection } from './log.ts';
import { PHRASING } from './questions.ts';

/**
 * The Status check loop: every 5 minutes, every Orchestrator (Resting ones included) gets a digest,
 * Laya's answer, and a Verdict in which hard facts overrule Laya. Checks run one Orchestrator at a
 * time, and a pass never overlaps the previous one. Each Verdict goes to `onVerdict`, where the fleet engine turns transitions into Group chat Updates (feed/updates.ts) and wakes the PA (pa/wake.ts, #13).
 */

export const VERDICTS: VerdictName[] = ['progressing', 'needs-you', 'stalled', 'run-done', 'resting'];

/** What a Status check reads from the fleet engine. */
export interface CheckSource {
  orchestrators(): Orchestrator[];
  /** The raw herdr tab label (the Orchestrator's name may be a fallback). */
  tabLabel(tabId: string): string;
  /** The Lead agent's last message: its last transcript reply, or the tail of its pane. */
  lastMessage(paneId: string): Promise<string | null>;
  /** When the Orchestrator last moved (ms epoch), or 0 when that's unknown. */
  lastMoved(o: Orchestrator): number;
}

export class CorrectionError extends Error {}

export class StatusChecks {
  private readonly verdicts = new Map<string, Verdict>();
  private readonly source: CheckSource;
  private readonly laya: LayaRunner;
  private readonly onVerdict: (v: Verdict) => void;
  private readonly startedAt = Date.now();
  private running = false;
  /** Pending prompt re-checks, one per Orchestrator (see `checkSoon`). */
  private readonly soon = new Map<string, NodeJS.Timeout>();

  constructor(source: CheckSource, laya: LayaRunner, onVerdict: (v: Verdict) => void) {
    this.source = source;
    this.laya = laya;
    this.onVerdict = onVerdict;
  }

  /** The first pass runs after `firstDelayMs`, once herdr and the transcripts have been read. */
  start(intervalMs: number, firstDelayMs: number) {
    const run = () => void this.pass().catch((err) => console.error('[triage] status check pass failed:', (err as Error).message));
    setTimeout(() => {
      run();
      setInterval(run, intervalMs);
    }, firstDelayMs);
  }

  /**
   * Re-check one Orchestrator shortly after its status changed, instead of leaving its Verdict up to a full
   * interval out of date (e.g. Needs-you still showing after you answered). Repeated calls within `settleMs`
   * collapse into one check.
   */
  checkSoon(orchestratorId: string, settleMs = 4000) {
    const pending = this.soon.get(orchestratorId);
    if (pending) clearTimeout(pending);
    this.soon.set(
      orchestratorId,
      setTimeout(() => {
        this.soon.delete(orchestratorId);
        const o = this.source.orchestrators().find((x) => x.id === orchestratorId);
        if (!o) return;
        this.check(o).catch((err) => console.error(`[triage] re-check of ${orchestratorId} failed:`, (err as Error).message));
      }, settleMs),
    );
  }

  verdict(orchestratorId: string): Verdict | undefined {
    return this.verdicts.get(orchestratorId);
  }

  async pass(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const o of this.source.orchestrators()) {
        try {
          await this.check(o);
        } catch (err) {
          console.error(`[triage] status check of ${o.id} failed:`, (err as Error).message);
        }
      }
      // Orchestrators that are gone keep no Verdict.
      const live = new Set(this.source.orchestrators().map((o) => o.id));
      for (const id of [...this.verdicts.keys()]) if (!live.has(id)) this.verdicts.delete(id);
    } finally {
      this.running = false;
    }
  }

  private async check(o: Orchestrator) {
    const lastMessage = await this.source.lastMessage(o.leadPaneId);
    const now = Date.now();
    // Unknown activity counts from server start: nothing can be shown to have been quiet for longer.
    const moved = this.source.lastMoved(o) || this.startedAt;
    const facts = digestFacts(o, this.source.tabLabel(o.id), lastMessage, now - moved);
    const state = layaState(facts);
    const laya = await this.laya.classify(state, PHRASING);
    const decision = decide(facts, laya);
    const verdict: Verdict = { checkId: randomUUID(), orchestratorId: o.id, ...decision, laya, checkedAt: Date.now(), correction: null };
    logCheck({ checkId: verdict.checkId, ts: verdict.checkedAt, facts, state, phrasing: PHRASING, verdict });
    this.verdicts.set(o.id, verdict);
    this.onVerdict(verdict);
  }

  /** Record your correction of the Orchestrator's current Verdict. */
  correct(orchestratorId: string, checkId: string, correct: VerdictName): Verdict {
    const current = this.verdicts.get(orchestratorId);
    if (!current || current.checkId !== checkId) throw new CorrectionError('that Verdict has been replaced by a newer Status check');
    const next: Verdict = { ...current, correction: correct };
    logCorrection({ checkId, orchestratorId, ts: Date.now(), was: current.verdict, correct });
    this.verdicts.set(orchestratorId, next);
    this.onVerdict(next);
    return next;
  }
}
