import { createHash } from 'node:crypto';
import type { ActionItem, ActionItemSource, ActionItemWork, ActionItemSourceStatus, ActionItemsSummary, WisprEntry, WisprIngestResult } from '@shephrd/shared';
import { redact, redactDeep } from '../redact.ts';
import { factsExtract, type Extractor } from './extract.ts';
import { readGranolaNotes, type FetchLike } from './sources/granola.ts';
import { MAX_ENTRIES, MIN_ENTRY_TEXT } from './sources/wispr.ts';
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

/**
 * `<source>:<note or entry>:<hash of the line>`. From the words, not the position: an edited note is extracted again, and
 * a new line must never take over the dismissal or the request of the one that stood in its place. Safe in a URL path.
 */
const notePrefix = (source: ActionItemSource, key: string) => `${source}:${key.replace(/[^\w.-]/g, '_')}:`;
export const itemId = (source: ActionItemSource, key: string, summary: string) =>
  notePrefix(source, key) + createHash('sha256').update(summary.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).digest('hex').slice(0, 12);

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
  /** Every note changed before this was read (ms epoch). Unlike `granola.at`, it stays put while a backlog is left. */
  private granolaReadTo: number | null = null;
  /** The Wispr posts run one after the other: the Mac retries one that timed out while the first is still reading. */
  private wispr: Promise<unknown> = Promise.resolve();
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

  /** Text → items under `itemId`s, a repeated line once; the text is dropped on return. Facts take over when the model fails. */
  private async extractInto(source: ActionItemSource, key: string, title: string, at: number, text: string): Promise<StoredItem[]> {
    const lines = (await this.deps.extract(text, { source, title }).catch(() => null)) ?? factsExtract(text);
    const byId = new Map(lines.map((l) => redact(l)).map((summary) => [itemId(source, key, summary), summary]));
    return [...byId].map(([id, summary]) => ({ id, source, summary, title, at }));
  }

  /**
   * Wispr: new dictations from the Mac app (or the data export). Entries read before, and very short ones, are skipped.
   * At most `MAX_ENTRIES` new ones a call; `remaining` says how many are left for the next.
   */
  ingestWispr(entries: WisprEntry[]): Promise<WisprIngestResult> {
    const run = this.wispr.then(() => this.readWispr(entries));
    this.wispr = run.catch(() => {});
    return run;
  }

  private async readWispr(entries: WisprEntry[]): Promise<WisprIngestResult> {
    const unread = entries.filter((e) => !this.deps.store.seen(`wispr:${e.id}`));
    const fresh = unread.slice(0, MAX_ENTRIES);
    let items = 0;
    for (const e of fresh) {
      // Saved before the entry counts as read: a restart halfway through a batch must not lose its to-dos.
      if (e.text.trim().length >= MIN_ENTRY_TEXT) {
        const found = await this.extractInto('wispr', e.id, 'Dictation', e.at, e.text);
        this.deps.store.add(found);
        items += found.length;
      }
      this.deps.store.markSeen(`wispr:${e.id}`, this.now());
    }
    if (fresh.length) this.changed();
    return { ok: true, accepted: fresh.length, items, remaining: unread.length - fresh.length };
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
    const started = this.now();
    const since = this.granolaReadTo ? this.granolaReadTo - 10 * MINUTE : started - LOOKBACK_MS;
    const { notes, complete } = await readGranolaNotes(this.deps.fetch ?? fetch, key, since, (id, updated) => this.deps.store.seen(`granola:${id}:${updated}`));
    for (const n of notes) {
      // An edited note's lines replace its old ones, except those the user dismissed or sent off.
      if (n.text.trim()) this.deps.store.replace(notePrefix('granola', n.id), await this.extractInto('granola', n.id, n.title, n.at, n.text));
      this.deps.store.markSeen(`granola:${n.id}:${n.updatedAt}`, this.now());
    }
    // Cut short: the older notes are still to read, so the next read starts from the same place (the read ones are skipped).
    if (complete) this.granolaReadTo = started;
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
