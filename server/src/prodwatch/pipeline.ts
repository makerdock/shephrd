import type { Anomaly, AnomalyState, ServerEvent } from '@shephrd/shared';
import { recordAction } from '../audit.ts';
import { redactPersonal } from '../redact.ts';
import { BUTTONS, anomalyCard, digestCard, type CardPhase } from './card.ts';
import { DAY_MS, startOfDay } from './baseline.ts';
import { clearFix, failFix, getDigestCard, getFix, getResearch, researchStartedSince, saveTriage, saveUnreadable, setDigestCard, startFix, startResearch } from './pipeline-store.ts';
import { fixAnomalyIdIn, fixBrief } from './fix-brief.ts';
import { anomalyIdIn, prodwatchBrief } from './research-brief.ts';
import { bumpBudget, dayKey, getAnomaly, getSettings, getSource, listAnomalies, readBudget, saveAnomaly } from './store.ts';
import { IssueError, whyFailed, type IssueOpener } from './issue.ts';
import { parseTriage, type Triage } from './triage.ts';

/**
 * What happens after the scanner admits an anomaly (docs/plans/prod-watch.md §4), and the one place that knows the
 * anomaly state machine.
 *
 *   open → researching → triaged → fix-ready | issue-opened;  dismissed, muted and resolved end it.
 *
 * - Only mode `on` runs any of it. In `detect-only` nothing is spawned and no brief is sent (the scanner doesn't even
 *   call `onAdmitted`); `drain` and `tick` check the mode again, so switching the mode off stops the pipeline at once.
 * - Budgets: at most `caps.researchPerDay` research Sessions a day, 2 at once everywhere, 1 per Workspace. An anomaly
 *   over budget WAITS in `open` with a card line saying why, and starts when a slot frees. Counted in `prodwatch_budget`.
 * - Exactly once: the state moves to `researching` BEFORE the brief is sent, and only an `open` anomaly is ever started,
 *   so a rescan (which only bumps counters) or a second `onAdmitted` can't send a second brief. A regression reopens the
 *   anomaly (the scanner sets it `open` again) and is a new run.
 * - The brief goes to the Workspace agent the way Routines' `[report]` does (`WorkspaceAgent.report`), never through
 *   the Supervisor's instruction path.
 * - A delivery that can't be read leaves the anomaly `researching` with "research output unreadable". Nothing retries it.
 * - The fix path (fix-brief.ts): after triage says `small` (mode `on` only) the server sends ONE `[prodwatch]` fix brief to the
 *   Workspace agent (a cloud Session, outcome `pr`), or the user's Start work does it for any size (not in mode `off`).
 *   Once per anomaly, guarded by the `prodwatch_fix` row (not a budget column: that is a shared type). The Session's
 *   `pr-opened` report (`reportTap`) moves `triaged → fix-ready` with the PR link; `blocked` leaves it `triaged` with the
 *   reason on the card and no retry but the user's own click. Nothing here, or anywhere in Prod watch, merges, deploys or
 *   reverts: the merge is the user's click on GitHub.
 * - One card per anomaly (`recordDecision` with `updates: cardId`), plus one digest card per Workspace and day for the
 *   anomalies the card cap pushed out.
 */

/**
 * Set by the live wiring (pipeline-wire.ts): where a delivered answer is offered to the pipeline. `workspace-agent/routes.ts`
 * calls it after it stores a delivery, like `cardSink` in chat-ask.ts, so that file needs no handle on the pipeline.
 */
export const deliveryTap: { delivered: ((req: { requestId: string; requestText: string; text: string }) => void) | null } = { delivered: null };

/**
 * Set by the live wiring, like `deliveryTap`: where a Session's report (`report_to_workspace`, any status) is offered to the
 * pipeline. `workspace-agent/routes.ts` calls it after it stores a report; the fix path reads `pr-opened` and `blocked`.
 */
export const reportTap: { reported: ((r: { status: string; requestText: string; summary: string; needs: string }) => void) | null } = { reported: null };

export const MAX_CONCURRENT = 2;
export const MAX_PER_WORKSPACE = 1;
/** A research Session this old no longer counts as running (it stays `researching`; nothing respawns it). */
export const RESEARCH_STALE_MS = 3 * 3_600_000;
export const MUTE_MS = 7 * DAY_MS;
export const MUTE_FOREVER = Number.MAX_SAFE_INTEGER;
export const TICK_MS = 60_000;

const TRANSITIONS: Record<AnomalyState, readonly AnomalyState[]> = {
  open: ['researching', 'dismissed', 'muted', 'resolved'],
  researching: ['triaged', 'dismissed', 'muted', 'resolved', 'open'],
  triaged: ['fix-ready', 'issue-opened', 'dismissed', 'muted', 'resolved', 'open'],
  'fix-ready': ['resolved', 'dismissed', 'muted', 'open'],
  'issue-opened': ['fix-ready', 'resolved', 'dismissed', 'muted', 'open'],
  dismissed: ['open'],
  muted: ['resolved'],
  resolved: ['open'],
};

export const canTransition = (from: AnomalyState, to: AnomalyState): boolean => TRANSITIONS[from].includes(to);

export class PipelineError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PipelineDeps {
  now?: () => number;
  /** `recordDecision` in the Workspace (chat-ask.ts): creates the card, or updates it when `updates` names it. */
  raiseCard(workspaceId: string, body: Record<string, unknown>): Promise<{ requestId: string; card: string }>;
  /** Takes a card off Needs-you (`cardSink.resolve`). */
  resolveCard?(workspaceId: string, card: string, reason: string): void;
  /** The `[prodwatch]` brief into the Workspace agent's inbox (`WorkspaceAgent.report(text, 'prodwatch')`). */
  sendBrief(workspaceId: string, text: string): void;
  workspaceName?(workspaceId: string): string;
  /** The deep path (T16): opens the GitHub issue. Absent = `open-issue` answers 409 `not_available`. */
  issues?: Pick<IssueOpener, 'open'>;
  audit?: typeof recordAction;
  log?(msg: string): void;
}

/** A fix may start from a triaged anomaly, and from one whose issue is open (the card asks "Start work on it?"). */
const fixable = (a: Anomaly) => a.state === 'triaged' || (a.state === 'issue-opened' && !!a.issueUrl);

const isOn = () => getSettings().mode === 'on';

export class ProdWatchPipeline {
  private readonly d: PipelineDeps;
  private chain: Promise<void> = Promise.resolve();
  private readonly shown = new Map<string, string>();
  /** Publishes the `prodwatch` SSE event; the router binds it to the scanner's state. */
  publish: () => void = () => {};
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: PipelineDeps) {
    this.d = deps;
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.enqueue(() => this.tickNow()), TICK_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when everything queued so far has run (tests, and shutdown). */
  async idle(): Promise<void> {
    // Work queued by work already in the chain (a card sync after an issue opened) extends it while we wait.
    let c: Promise<void>;
    do {
      c = this.chain;
      await c;
    } while (c !== this.chain);
  }

  private enqueue(fn: () => Promise<void>) {
    this.chain = this.chain.then(fn).catch((err) => this.d.log?.(`[prodwatch] pipeline: ${(err as Error).message}`));
  }

  // ---- State machine -----------------------------------------------------------------------

  /** Moves an anomaly to `to` (rejecting a step the machine doesn't allow) and saves it. Returns the saved anomaly. */
  transition(id: string, to: AnomalyState, patch: Partial<Anomaly> = {}): Anomaly {
    const a = getAnomaly(id);
    if (!a) throw new PipelineError(404, 'not_found', `No anomaly ${id}`);
    if (!canTransition(a.state, to)) throw new PipelineError(409, 'invalid_transition', `An anomaly that is ${a.state} cannot become ${to}`);
    const next = { ...a, ...patch, state: to };
    saveAnomaly(next);
    return next;
  }

  // ---- Entry points ------------------------------------------------------------------------

  /** The scanner's `onAdmitted` (mode `on`): card it, then research it if the budget allows. */
  onAdmitted(a: Anomaly) {
    this.enqueue(async () => {
      if (!isOn()) return;
      await this.drainNow();
      await this.syncDigests();
    });
  }

  /** The scanner resolved an anomaly (gone for 24 h): take its card off and free its slot. */
  onResolved(a: Anomaly) {
    this.enqueue(async () => {
      this.closeCard(a, 'No longer seen for 24 hours.');
      await this.drainNow();
    });
  }

  tick(): Promise<void> {
    this.enqueue(() => this.tickNow());
    return this.idle();
  }

  private async tickNow() {
    if (!isOn()) return;
    const now = this.now();
    for (const a of listAnomalies()) {
      // A time-limited mute that ran out.
      if (a.state === 'muted' && a.cooldownUntil !== null && a.cooldownUntil <= now) {
        this.transition(a.id, 'resolved');
        this.publish();
      }
    }
    await this.drainNow();
    await this.syncDigests();
  }

  // ---- Starting research ---------------------------------------------------------------------

  /** Starts research for every waiting anomaly that now has a slot, oldest first. */
  async drain(): Promise<void> {
    this.enqueue(() => this.drainNow());
    return this.idle();
  }

  private async drainNow() {
    if (!isOn()) return;
    const now = this.now();
    const waiting = listAnomalies()
      .filter((a) => a.state === 'open' && a.cooldownUntil !== null && now - a.lastSeen < DAY_MS)
      .sort((x, y) => x.firstSeen - y.firstSeen);
    for (const a of waiting) {
      const verdict = this.canStart(a, now);
      if (verdict !== null) {
        await this.sync(a.id, { kind: 'waiting', why: verdict });
        continue;
      }
      const sent = this.spawnResearch(a, now);
      await this.sync(a.id, sent ? { kind: 'researching' } : { kind: 'waiting', why: 'the brief could not be sent; it will try again' });
    }
  }

  private running(now: number): Anomaly[] {
    const fresh = researchStartedSince(now - RESEARCH_STALE_MS);
    return listAnomalies().filter((a) => a.state === 'researching' && fresh.has(a.id));
  }

  /** Why this anomaly can't start now, or null when it can. */
  private canStart(a: Anomaly, now: number): string | null {
    const caps = getSettings().caps;
    const used = readBudget(now).researchSessions;
    if (used >= caps.researchPerDay) return `${used} of ${caps.researchPerDay} research Sessions used today`;
    const running = this.running(now);
    if (running.some((r) => r.workspaceId === a.workspaceId)) return `another research Session is running in this Workspace`;
    if (running.length >= MAX_CONCURRENT) return `${running.length} research Sessions are running`;
    return null;
  }

  /** Moves to `researching` first, then sends the brief once. False when it could not be sent (back to `open`). */
  private spawnResearch(a: Anomaly, now: number): boolean {
    const source = getSource(a.sourceId);
    const next = this.transition(a.id, 'researching');
    startResearch(a.id, now);
    clearFix(a.id);
    try {
      this.d.sendBrief(a.workspaceId, prodwatchBrief(next, source ?? { kind: 'shephrd-journal' }));
    } catch (err) {
      this.transition(a.id, 'open');
      this.audit('research-spawn', a, 'error', (err as Error).message);
      return false;
    }
    bumpBudget('researchSessions', 1, now);
    this.audit('research-spawn', a, 'ok', `brief sent for ${a.id}`);
    this.publish();
    return true;
  }

  // ---- Research delivery -----------------------------------------------------------------------

  /**
   * A research Session delivered (`report_to_workspace` status `delivered`, outcome `answer`). `requestText` is its
   * request (which carries `prodwatch:<id>`), `text` its summary and details. Anything that isn't a research delivery
   * for a `researching` anomaly is ignored.
   */
  delivered(req: { requestId: string; requestText: string; text: string }) {
    const id = anomalyIdIn(req.requestText) ?? anomalyIdIn(req.text);
    if (!id) return;
    this.enqueue(async () => {
      const a = getAnomaly(id);
      if (!a || a.state !== 'researching' || !getResearch(id)) return;
      const parsed = parseTriage(req.text);
      if (parsed.ok) {
        saveTriage(id, parsed.triage);
        this.transition(id, 'triaged', { requestId: req.requestId });
        this.audit('research-delivered', a, 'ok', `${parsed.triage.confidence}/${parsed.triage.size}`);
        await this.sync(id, { kind: 'triaged', triage: parsed.triage });
        if (parsed.triage.size === 'small' && isOn()) this.spawnFix(id, 'auto');
        if (parsed.triage.size !== 'small' && isOn() && this.d.issues) await this.createIssue(getAnomaly(id)!, parsed.triage, true).catch(() => null);
      } else {
        saveUnreadable(id, parsed.reason);
        saveAnomaly({ ...a, requestId: req.requestId });
        this.audit('research-delivered', a, 'error', `unreadable: ${parsed.reason}`);
        await this.sync(id, { kind: 'unreadable', reason: parsed.reason });
      }
      this.publish();
      await this.drainNow();
    });
  }

  // ---- User actions ----------------------------------------------------------------------------

  mute(id: string, forever = false): Anomaly {
    const now = this.now();
    const a = this.transition(id, 'muted', { cooldownUntil: forever ? MUTE_FOREVER : now + MUTE_MS });
    this.after(a, forever ? 'Muted for good.' : 'Muted for 7 days.');
    return a;
  }

  dismiss(id: string): Anomaly {
    const a = this.transition(id, 'dismissed');
    this.after(a, 'Dismissed.');
    return a;
  }

  /**
   * Start work: the user's click on a triaged anomaly of any size. Prepares a fix PR through the Workspace agent, once:
   * a second click (or one after the fix started or finished) returns the anomaly as it is. Refused in mode `off`, and for
   * an anomaly that research has not triaged. A fix that failed can be started again by this click, never by itself.
   */
  startWork(id: string): Anomaly {
    const a = this.need(id);
    if (getSettings().mode === 'off') throw new PipelineError(409, 'off', 'Prod watch is off');
    const fix = getFix(id);
    if (fix && !fix.error) return a;
    if (a.state === 'fix-ready') return a;
    if (!fixable(a) || !getResearch(id)?.triage) throw new PipelineError(409, 'not_triaged', `Research has not triaged this anomaly yet (it is ${a.state})`);
    this.audit('start-work', a, 'ok', `the user started work (${getResearch(id)!.triage!.size})`);
    if (!this.spawnFix(id, 'user')) throw new PipelineError(502, 'brief_failed', 'The Workspace agent could not be reached; try again');
    return getAnomaly(id)!;
  }

  /** Records the guard row first, then sends the fix brief once. False when it could not be sent (the row says why). */
  private spawnFix(id: string, trigger: 'auto' | 'user'): boolean {
    const a = getAnomaly(id);
    const triage = getResearch(id)?.triage;
    if (!a || !fixable(a) || !triage) return false;
    const fix = getFix(id);
    if (fix && !fix.error) return false;
    startFix(id, this.now(), trigger);
    try {
      this.d.sendBrief(a.workspaceId, fixBrief(a, getSource(a.sourceId) ?? { kind: 'shephrd-journal' }, triage, trigger));
    } catch (err) {
      failFix(id, 'the Workspace agent could not be reached');
      this.audit('fix-spawn', a, 'error', `${trigger}: ${(err as Error).message}`);
      this.enqueue(() => this.sync(id));
      this.publish();
      return false;
    }
    this.audit('fix-spawn', a, 'ok', `${trigger}: fix brief sent for ${a.id}`);
    this.enqueue(() => this.sync(id));
    this.publish();
    return true;
  }

  /**
   * A Session report (`reportTap`). Only a fix Session's (its request carries `prodwatch:<id> fix:`) `pr-opened` and
   * `blocked` count: the first moves the anomaly to `fix-ready` with the PR link, the second records why there is no PR.
   */
  reported(r: { status: string; requestText: string; summary: string; needs: string }) {
    const id = fixAnomalyIdIn(r.requestText);
    if (!id || (r.status !== 'pr-opened' && r.status !== 'blocked')) return;
    this.enqueue(async () => {
      const a = getAnomaly(id);
      if (!a || !fixable(a) || !getFix(id)) return;
      if (r.status === 'pr-opened') {
        const url = prUrlIn(`${r.summary}\n${r.needs}`);
        if (!url) return this.audit('fix-pr', a, 'error', 'pr-opened report without a GitHub PR link');
        this.transition(id, 'fix-ready', { prUrl: url });
        await this.sync(id);
        this.audit('fix-pr', a, 'ok', `PR ${url}`);
      } else {
        const why = redactPersonal(r.needs || r.summary).replace(/\s+/g, ' ').trim().slice(0, 200) || 'the fix Session could not finish';
        failFix(id, why);
        this.audit('fix-pr', a, 'error', `blocked: ${why}`);
        await this.sync(id);
      }
      this.publish();
    });
  }

  /**
   * Open issue only (the deep path, issue.ts): the button on a triaged card, or a second call after it. The user's click
   * may open the issue on a public repo too. A second call returns the existing issue (`issue_url`, or an open issue with
   * the anomaly's marker). A failure leaves the anomaly `triaged` with the error on its card; nothing retries it.
   */
  async openIssue(id: string): Promise<Anomaly> {
    const a = this.need(id);
    if (a.state === 'issue-opened' && a.issueUrl) return a;
    if (!this.d.issues) throw new PipelineError(409, 'not_available', 'Open issue is not available');
    const triage = getResearch(id)?.triage;
    if (a.state !== 'triaged' || !triage) throw new PipelineError(409, 'not_triaged', `Research has not finished for ${id}: there is nothing to put in an issue yet`);
    return this.createIssue(a, triage, false) as Promise<Anomaly>;
  }

  /** Runs the opener for a triaged anomaly. `auto`: a public repo is left to the user's click (returns null). */
  private async createIssue(a: Anomaly, triage: Triage, auto: boolean): Promise<Anomaly | null> {
    try {
      const r = await this.d.issues!.open(a, triage, getSource(a.sourceId), auto);
      if (r.kind === 'needs-click') {
        this.enqueue(() => this.sync(a.id, { kind: 'triaged', triage, note: `The repo is ${r.visibility === 'public' ? 'public' : 'not confirmed private'}, so no issue was opened by itself. "${BUTTONS.openIssue}" opens it.` }, true));
        return null;
      }
      // Re-read: the anomaly may have moved while gh ran.
      const cur = this.need(a.id);
      if (cur.state === 'issue-opened' && cur.issueUrl) return cur;
      const next = this.transition(a.id, 'issue-opened', { issueUrl: r.url });
      if (auto) await this.sync(a.id, { kind: 'issue-opened', issueUrl: r.url });
      else this.enqueue(() => this.sync(a.id, { kind: 'issue-opened', issueUrl: r.url }));
      this.audit('issue-open', a, 'ok', `${r.kind} ${r.repo} ${r.url}${auto ? ' (auto)' : ''}`);
      this.publish();
      return next;
    } catch (err) {
      const msg = err instanceof IssueError ? err.message : whyFailed(err);
      this.audit('issue-open', a, 'error', msg);
      this.enqueue(() => this.sync(a.id, { kind: 'issue-failed', why: msg, triage }, true));
      if (err instanceof IssueError) throw err;
      throw new PipelineError(502, 'gh_failed', msg);
    }
  }

  /** The fix PR is ready for review (the card links it; there is no merge button). */
  markFixReady(id: string, prUrl: string): Anomaly {
    const a = this.transition(id, 'fix-ready', { prUrl });
    this.enqueue(() => this.sync(id, { kind: 'fix-ready', prUrl }));
    return a;
  }

  /** For the deep path: the issue is open. */
  markIssueOpened(id: string, issueUrl: string): Anomaly {
    const a = this.transition(id, 'issue-opened', { issueUrl });
    this.enqueue(() => this.sync(id, { kind: 'issue-opened', issueUrl }));
    return a;
  }

  private need(id: string): Anomaly {
    const a = getAnomaly(id);
    if (!a) throw new PipelineError(404, 'not_found', `No anomaly ${id}`);
    return a;
  }

  private after(a: Anomaly, reason: string) {
    this.closeCard(a, reason);
    this.publish();
    this.enqueue(() => this.drainNow());
  }

  /** A pick on one of our cards (the SSE `request` event with `chat.chosen`): runs the button. */
  onEvent(ev: ServerEvent) {
    if (ev.type !== 'request') return;
    const chat = ev.request.chat;
    if (chat?.kind !== 'decision' || !chat.chosen) return;
    const card = `ask:${ev.request.id}`;
    const a = listAnomalies().find((x) => x.cardId === card);
    if (!a) return;
    const label = chat.choices?.find((c) => c.key === chat.chosen)?.label;
    try {
      if (label === BUTTONS.mute) this.mute(a.id);
      else if (label === BUTTONS.dismiss) this.dismiss(a.id);
      else if (label === BUTTONS.startWork) this.startWork(a.id);
      else if (label === BUTTONS.openIssue) void this.openIssue(a.id).catch((e) => this.d.log?.(`[prodwatch] open-issue: ${(e as Error).message}`));
    } catch (err) {
      if (err instanceof PipelineError && err.code === 'not_available') {
        this.enqueue(() => this.sync(a.id, { kind: 'not-available', what: 'Open issue only', triage: getResearch(a.id)?.triage ?? null }, true));
      }
    }
  }

  // ---- Cards -----------------------------------------------------------------------------------

  /** The phase an anomaly's card is in, from what is stored. */
  private phaseOf(a: Anomaly): CardPhase {
    const r = getResearch(a.id);
    switch (a.state) {
      case 'triaged': {
        const fix = getFix(a.id);
        if (fix) return fix.error ? { kind: 'fix-failed', reason: fix.error } : { kind: 'fix-started' };
        return r?.triage ? { kind: 'triaged', triage: r.triage } : { kind: 'researching' };
      }
      case 'fix-ready':
        return { kind: 'fix-ready', prUrl: a.prUrl };
      case 'issue-opened': {
        const fix = getFix(a.id);
        if (fix) return fix.error ? { kind: 'fix-failed', reason: fix.error } : { kind: 'fix-started' };
        return { kind: 'issue-opened', issueUrl: a.issueUrl };
      }
      case 'researching':
        return r?.error ? { kind: 'unreadable', reason: r.error } : { kind: 'researching' };
      default:
        return { kind: 'researching' };
    }
  }

  /** Writes or updates the anomaly's one card for `phase` (default: from its state). Skips a write that would change nothing. */
  private async sync(id: string, phase?: CardPhase, force = false) {
    const a = getAnomaly(id);
    if (!a || a.state === 'dismissed' || a.state === 'muted' || a.state === 'resolved') return;
    const p = phase ?? this.phaseOf(a);
    const body = anomalyCard(a, getSource(a.sourceId), p);
    const sig = JSON.stringify([body.headline, body.context, a.cardId]);
    if (!force && this.shown.get(id) === sig) return;
    const r = await this.d.raiseCard(a.workspaceId, { ...body, ...(a.cardId ? { updates: a.cardId } : {}) });
    this.shown.set(id, JSON.stringify([body.headline, body.context, r.card]));
    const cur = getAnomaly(id);
    if (cur && cur.cardId !== r.card) saveAnomaly({ ...cur, cardId: r.card });
  }

  private closeCard(a: Anomaly, reason: string) {
    this.shown.delete(a.id);
    if (!a.cardId) return;
    try {
      this.d.resolveCard?.(a.workspaceId, a.cardId, reason);
    } catch {
      /* the card was already gone */
    }
  }

  /** One digest card per Workspace and day for anomalies that took no card slot of their own. */
  private async syncDigests() {
    const now = this.now();
    const from = startOfDay(now);
    const day = dayKey(now);
    const byWorkspace = new Map<string, Anomaly[]>();
    for (const a of listAnomalies({ openOnly: true })) {
      if (a.state !== 'open' || a.cooldownUntil !== null || a.firstSeen < from) continue;
      byWorkspace.set(a.workspaceId, [...(byWorkspace.get(a.workspaceId) ?? []), a]);
    }
    for (const [workspaceId, list] of byWorkspace) {
      const name = this.d.workspaceName?.(workspaceId) ?? workspaceId;
      const body = digestCard(name, list);
      const key = `digest:${workspaceId}:${day}`;
      const sig = JSON.stringify([body.headline, body.context]);
      if (this.shown.get(key) === sig) continue;
      const existing = getDigestCard(workspaceId, day);
      const r = await this.d.raiseCard(workspaceId, { ...body, ...(existing ? { updates: existing } : {}) });
      setDigestCard(workspaceId, day, r.card);
      this.shown.set(key, sig);
    }
  }

  private audit(what: string, a: Anomaly, outcome: 'ok' | 'error', detail: string) {
    void (this.d.audit ?? recordAction)({ who: 'prodwatch', what, target: a.workspaceId, outcome, detail: redactPersonal(`${a.id}: ${detail}`) }, this.now()).catch(() => {});
  }
}

/** The first GitHub pull request link in `text`: the only kind of link a fix report may put on a card. */
export const prUrlIn = (text: string): string | null => text.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/)?.[0] ?? null;
