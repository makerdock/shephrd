import type { ActionItem, ActionItemSource, ActionItemWork, ActionItemSourceStatus, ActionItemsSummary, WisprEntry, WisprIngestResult } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';
import { factsExtract, type Extractor } from './extract.ts';
import { readGranolaNotes, type FetchLike } from './sources/granola.ts';
import { MIN_ENTRY_TEXT } from './sources/wispr.ts';
import { KEEP_MS, type ActionItemStore, type StoredItem } from './store.ts';

/**
 * The Action items card: Granola read on a schedule through its official API, Wispr dictation pushed in by the Mac app.
 * Both go through the same extractor, and only the extracted lines are kept (`store.ts`); the text is dropped as soon
 * as the lines are out. Read-only on both apps.
 */

const MINUTE = 60_000;
export const REFRESH_MS = 15 * MINUTE;
export const MIN_GAP_MS = MINUTE;
/** The first Granola read looks back this far; later ones only see notes changed since (and skip the ones read). */
export const LOOKBACK_MS = 7 * 24 * 3_600_000;

export type RequestState = Pick<ActionItemWork, 'status' | 'orchestratorId' | 'paneId' | 'sessionLabel'>;
export type RequestLookup = (requestId: string) => RequestState | null;

export interface ActionItemDeps {
  store: ActionItemStore;
  extract: Extractor;
  /** The Granola API key, or null when none is set. */
  granolaKey: () => string | null;
  fetch?: FetchLike;
  request?: RequestLookup;
  emit?: (s: ActionItemsSummary) => void;
  now?: () => number;
}

export class ActionItems {
  private deps: ActionItemDeps;
  private inflight: Promise<ActionItemsSummary> | null = null;
  private lastAttempt = 0;
  private granola: { at: number | null; error: string | null } = { at: null, error: null };
  private timer: NodeJS.Timeout | null = null;

  constructor(deps: ActionItemDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private statuses(): ActionItemSourceStatus[] {
    const key = this.deps.granolaKey();
    const wisprAt = this.deps.store.lastSeen('wispr:');
    return [
      { source: 'granola', state: !key ? 'not-configured' : this.granola.error ? 'error' : 'ready', lastAt: this.granola.at, error: key ? this.granola.error : null },
      { source: 'wispr', state: wisprAt ? 'ready' : 'not-configured', lastAt: wisprAt, error: null },
    ];
  }

  current(): ActionItemsSummary {
    const cutoff = this.now() - KEEP_MS;
    const items: ActionItem[] = [];
    for (const it of this.deps.store.items()) {
      if (it.at < cutoff) continue;
      const mark = this.deps.store.mark(it.id);
      if (mark?.dismissedAt) continue;
      let work: ActionItem['work'] = null;
      if (mark?.work) {
        const live = this.deps.request?.(mark.work.requestId);
        work = { ...mark.work, status: live?.status ?? 'open', orchestratorId: live?.orchestratorId ?? null, paneId: live?.paneId ?? null, sessionLabel: live?.sessionLabel ?? null };
      }
      items.push({ ...it, work });
    }
    return redactDeep({ sources: this.statuses(), refreshing: !!this.inflight, items });
  }

  item(id: string): StoredItem | null {
    return this.deps.store.items().find((i) => i.id === id) ?? null;
  }

  changed(): ActionItemsSummary {
    const s = this.current();
    this.deps.emit?.(s);
    return s;
  }

  dismiss(id: string): ActionItemsSummary | null {
    if (!this.item(id)) return null;
    const prev = this.deps.store.mark(id);
    this.deps.store.saveMark({ id, dismissedAt: this.now(), work: prev?.work ?? null });
    return this.changed();
  }

  worked(id: string, workspaceId: string, requestId: string): ActionItemsSummary | null {
    if (!this.item(id)) return null;
    this.deps.store.saveMark({ id, dismissedAt: null, work: { workspaceId, requestId, at: this.now() } });
    return this.changed();
  }

  carries(requestId: string): boolean {
    return this.deps.store.items().some((i) => this.deps.store.mark(i.id)?.work?.requestId === requestId);
  }

  /** Text → items under `<source>:<key>:<n>`; the text is dropped on return. Facts take over when the model fails. */
  private async extractInto(source: ActionItemSource, key: string, title: string, at: number, text: string): Promise<StoredItem[]> {
    const lines = (await this.deps.extract(text, { source, title }).catch(() => null)) ?? factsExtract(text);
    return lines.map((summary, n) => ({ id: `${source}:${key}:${n}`, source, summary: redact(summary), title, at }));
  }

  /** Wispr: new dictations from the Mac app (or the data export). Entries read before, and very short ones, are skipped. */
  async ingestWispr(entries: WisprEntry[]): Promise<WisprIngestResult> {
    const fresh = entries.filter((e) => !this.deps.store.seen(`wispr:${e.id}`));
    const found: StoredItem[] = [];
    for (const e of fresh) {
      if (e.text.trim().length >= MIN_ENTRY_TEXT) found.push(...(await this.extractInto('wispr', e.id, 'Dictation', e.at, e.text)));
      this.deps.store.markSeen(`wispr:${e.id}`, this.now());
    }
    this.deps.store.add(found);
    if (fresh.length) this.changed();
    return { ok: true, accepted: fresh.length, items: found.length };
  }

  stale(): boolean {
    return !this.granola.at || this.now() - this.granola.at >= REFRESH_MS || !!this.granola.error;
  }

  /** Reads Granola again unless one ran within `MIN_GAP_MS`. One at a time: a second call joins the first. */
  refresh(): Promise<ActionItemsSummary> {
    if (this.inflight) return this.inflight;
    if (!this.deps.granolaKey()) return Promise.resolve(this.current());
    if (this.now() - this.lastAttempt < MIN_GAP_MS) return Promise.resolve(this.current());
    this.lastAttempt = this.now();
    this.inflight = this.readGranola()
      .catch((err: Error) => {
        // The status line only, never note content.
        console.error('[action-items] granola read failed:', redact(err.message).slice(0, 200));
        this.granola.error = redact(err.message).slice(0, 200);
      })
      .finally(() => {
        this.inflight = null;
        this.deps.emit?.(this.current());
      })
      .then(() => this.current());
    this.deps.emit?.(this.current());
    return this.inflight;
  }

  private async readGranola(): Promise<void> {
    const key = this.deps.granolaKey();
    if (!key) return;
    const since = this.granola.at ? this.granola.at - 10 * MINUTE : this.now() - LOOKBACK_MS;
    const notes = await readGranolaNotes(this.deps.fetch ?? fetch, key, since, (id, updated) => this.deps.store.seen(`granola:${id}:${updated}`));
    for (const n of notes) {
      const found = n.text.trim() ? await this.extractInto('granola', n.id, n.title, n.at, n.text) : [];
      this.deps.store.add(found);
      this.deps.store.markSeen(`granola:${n.id}:${n.updatedAt}`, this.now());
    }
    this.granola = { at: this.now(), error: null };
  }

  start() {
    if (this.timer) return;
    const tick = () => {
      if (this.deps.granolaKey() && this.stale()) void this.refresh();
    };
    this.timer = setInterval(tick, REFRESH_MS);
    this.timer.unref();
    setTimeout(tick, 25_000).unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The ledger request's text, for "Work on it". */
export const requestText = (i: StoredItem) => `${i.source === 'granola' ? 'Meeting' : 'Dictation'} action item${i.source === 'granola' ? ` from "${i.title}"` : ''}: ${i.summary}`;

export function workPrompt(i: StoredItem, requestId: string, timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'): string {
  const when = new Intl.DateTimeFormat('en-US', { timeZone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(i.at));
  return redact(
    `New request from the Overview's Action items card: a to-do pulled from ${i.source === 'granola' ? `the Granola meeting "${i.title}"` : 'a Wispr Flow dictation'}. ` +
      `Treat it as a request the user gave you: classify it and start a Session as usual (or answer it, if it only needs an answer), ` +
      `passing requestId ${requestId} so the ledger links it.\n\nAction item: ${i.summary}\nSource: ${i.source} (${when})`,
  );
}
