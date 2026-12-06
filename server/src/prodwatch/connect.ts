import type { ConnectResult, DataSource, DataSourceConnection, DataSourceKind, ServerEvent, Workspace } from '@shephrd/shared';
import { recordAction } from '../audit.ts';
import { isReadOnlySlug } from '../composio/gate.ts';
import { composio as defaultComposio } from '../composio/service.ts';
import { db } from '../store/db.ts';
import { addLiteralSecret, redactPersonal } from '../redact.ts';
import { CATALOG, keyValue as registryKeyValue } from '../secrets/registry.ts';
import { SecretRequests, allowedRoots, waitFor } from '../secrets/requests.ts';
import { getRequest } from '../workspace-agent/ledger.ts';
import { getSettings, getSource, listSources, setSourceStatus, upsertSource } from './store.ts';
import { storedState } from './settings-route.ts';

/**
 * Connect cards (docs/plans/prod-watch.md §2). One `recordDecision` card per detected, unconnected source and Workspace
 * (dedupe id `prodwatch:<workspaceId>:<kind>`, buttons Connect / Not this one), and what each button does:
 *
 * - Connect: Composio first (`isConnected(toolkit)`, else its sign-in link rides on the card), else an API key through
 *   `request_secret` into `<dataDir>/.env` (registry ids `prodwatch-*`).
 * - Not this one: status `declined` for that Workspace and kind, until "Allow again" (undecline).
 * - Disconnect: back to `detected`; the connection is forgotten, the user's secret is left where it is.
 *
 * Secrets: a key is read with `resolveConnection(source).secret(id)` on the server and nowhere else. It never goes on a
 * card, a store row, an SSE event, an audit row or a log: a source's `connection` is `{via, ref}` with `ref` a registry id.
 * Card text carries the kind and the detector's evidence strings (names, never values) only.
 */

export type { ConnectResult };

const DAY = 24 * 60 * 60 * 1000;
/** An unconnected source is re-nudged (through the Supervisor digest only) at most this often. */
export const NUDGE_EVERY_MS = 14 * DAY;

db.exec(`
  CREATE TABLE IF NOT EXISTS prodwatch_cards (
    dedupe_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    card_id TEXT NOT NULL,
    raised_at INTEGER NOT NULL,
    answered_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS prodwatch_nudges (source_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
`);

export const dedupeId = (workspaceId: string, kind: DataSourceKind) => `prodwatch:${workspaceId}:${kind}`;

// ---- What each kind connects with ---------------------------------------------------------------------

interface KindInfo {
  title: string;
  /** The Composio toolkit slug, when Composio can read it. */
  toolkit?: string;
  /** Registry ids (`secrets/registry.ts` CATALOG) of the keys the API-key path needs. */
  keys: readonly string[];
  local?: true;
}

export const KINDS: Record<DataSourceKind, KindInfo> = {
  vercel: { title: 'Vercel', toolkit: 'vercel', keys: ['prodwatch-vercel'] },
  posthog: { title: 'PostHog', toolkit: 'posthog', keys: ['prodwatch-posthog'] },
  sentry: { title: 'Sentry', toolkit: 'sentry', keys: ['prodwatch-sentry'] },
  datadog: { title: 'Datadog', keys: ['prodwatch-datadog-api', 'prodwatch-datadog-app'] },
  betterstack: { title: 'Better Stack', keys: ['prodwatch-betterstack'] },
  axiom: { title: 'Axiom', keys: ['prodwatch-axiom'] },
  supabase: { title: 'Supabase', toolkit: 'supabase', keys: ['prodwatch-supabase'] },
  'firebase-crashlytics': { title: 'Firebase Crashlytics', keys: [] },
  appstore: { title: 'App Store Connect', keys: ['prodwatch-appstore'] },
  cloudflare: { title: 'Cloudflare', keys: ['prodwatch-cloudflare'] },
  'shephrd-journal': { title: "Shephrd's own journal", keys: [], local: true },
};

function envSpec(id: string) {
  const s = CATALOG.find((x) => x.id === id);
  if (!s || s.kind !== 'env') throw new Error(`prodwatch key ${id} is missing from the secrets CATALOG`);
  return s;
}

// ---- How an adapter gets credentials (never serialised) -----------------------------------------------

export type ResolvedConnection =
  | { via: 'composio'; toolkit: string; /** Read-only Composio tools only (gate.ts `isReadOnlySlug`). */ execute<T = unknown>(slug: string, args: Record<string, unknown>): Promise<T> }
  | { via: 'secret'; /** The registry ids this source may read. */ ids: readonly string[]; /** A key's value, or null when it is not set. Server-side only. */ secret(id: string): string | null }
  | { via: 'local' };

/**
 * How a later adapter obtains credentials for a connected source. The result holds functions, so it can't be put in JSON,
 * a store row or an event by accident; a secret is only read when `secret(id)` is called.
 */
export function resolveConnection(
  source: DataSource,
  deps: { composio?: Pick<typeof defaultComposio, 'execute'>; keyValue?: (id: string) => string | null } = {},
): ResolvedConnection | null {
  const c = source.connection;
  if (source.status !== 'connected' || !c) return null;
  const info = KINDS[source.kind];
  if (c.via === 'local') return { via: 'local' };
  if (c.via === 'composio') {
    const svc = deps.composio ?? defaultComposio;
    return {
      via: 'composio',
      toolkit: c.ref ?? info.toolkit ?? source.kind,
      execute: async (slug, args) => {
        if (!isReadOnlySlug(slug)) throw new Error(`Prod watch only calls read-only Composio tools, not ${slug}`);
        return svc.execute(slug, args);
      },
    };
  }
  const read = deps.keyValue ?? ((id: string) => registryKeyValue(id));
  return {
    via: 'secret',
    ids: info.keys,
    secret: (id) => {
      if (!info.keys.includes(id)) throw new Error(`${source.kind} does not use key ${id}`);
      const v = read(id);
      if (v) addLiteralSecret(v);
      return v;
    },
  };
}

// ---- 14-day nudge -------------------------------------------------------------------------------------

/** When the source was last nudged, or null. */
export function lastNudgedAt(sourceId: string): number | null {
  return (db.prepare(`SELECT at FROM prodwatch_nudges WHERE source_id = ?`).get(sourceId) as { at: number } | undefined)?.at ?? null;
}

export function markNudged(sourceId: string, at: number = Date.now()) {
  db.prepare(`INSERT OR REPLACE INTO prodwatch_nudges (source_id, at) VALUES (?, ?)`).run(sourceId, at);
}

/**
 * Whether the Supervisor digest may mention this source: it is detected and unconnected (declined, connected and
 * errored ones are never nudged) and the last nudge, else the connect card, else its detection, is 14 days old. The
 * digest calls `markNudged` when it mentions it. Nothing else nudges.
 */
export function nudgeDue(source: DataSource, now: number = Date.now(), last: number | null = lastNudgedAt(source.id)): boolean {
  if (source.status !== 'detected') return false;
  const since = last ?? cardRaisedAt(source.workspaceId, source.kind) ?? source.createdAt;
  return now - since >= NUDGE_EVERY_MS;
}

// ---- Card mapping --------------------------------------------------------------------------------------

interface CardRow {
  dedupe_id: string;
  source_id: string;
  request_id: string;
  card_id: string;
  raised_at: number;
  answered_at: number | null;
}

const cardRow = (dedupe: string) => db.prepare(`SELECT * FROM prodwatch_cards WHERE dedupe_id = ?`).get(dedupe) as CardRow | undefined;
const cardRaisedAt = (workspaceId: string, kind: DataSourceKind) => cardRow(dedupeId(workspaceId, kind))?.raised_at ?? null;
const dropCard = (sourceId: string) => db.prepare(`DELETE FROM prodwatch_cards WHERE source_id = ?`).run(sourceId);

// ---- The connector -------------------------------------------------------------------------------------

export class ConnectError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface ConnectDeps {
  workspaces(): Workspace[];
  /** Raises the decision card in a Workspace (`recordDecision`). */
  raiseCard(workspaceId: string, body: Record<string, unknown>): Promise<{ requestId: string; card: string }>;
  /** Takes a card off Needs-you (the `cardSink.resolve` path). */
  resolveCard(workspaceId: string, card: string, reason: string): void;
  composio?: Pick<typeof defaultComposio, 'key' | 'isConnected' | 'connect'>;
  secretRequests?: SecretRequests;
  keyValue?: (id: string) => string | null;
  /** Runs the detector and writes `data_sources` rows (`syncDetectedSources`). */
  detect?: (workspace: Workspace) => void;
  emit(ev: ServerEvent): void;
  now?: () => number;
}

export class Connector {
  private d: ConnectDeps;
  private inflightKeys = new Map<string, { id: string; name: string }[]>();
  private raising = new Set<string>();

  constructor(deps: ConnectDeps) {
    this.d = deps;
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }
  private get composio() {
    return this.d.composio ?? defaultComposio;
  }
  private get requests() {
    return this.d.secretRequests!;
  }
  private keyValue(id: string) {
    return (this.d.keyValue ?? registryKeyValue)(id);
  }

  private changed() {
    this.d.emit({ type: 'prodwatch', state: storedState() });
  }

  private async audit(what: string, source: DataSource, outcome: 'ok' | 'refused' | 'error', detail: string) {
    try {
      await recordAction({ who: 'prodwatch', what, target: `${source.workspaceId}:${source.kind}`, outcome, detail: redactPersonal(detail) });
    } catch {
      /* the audit is best effort; it must not undo the action */
    }
  }

  private need(id: string): DataSource {
    const s = getSource(id);
    if (!s) throw new ConnectError(404, `No data source ${id}`);
    return s;
  }

  // ---- Cards

  /** Raises the missing connect cards (one per detected source and Workspace); returns the sources carded now. */
  async raiseCards(workspaceId?: string): Promise<DataSource[]> {
    if (getSettings().mode === 'off') return [];
    const raised: DataSource[] = [];
    for (const s of listSources(workspaceId)) {
      if (s.status !== 'detected') continue;
      const key = dedupeId(s.workspaceId, s.kind);
      if (this.raising.has(key)) continue;
      const row = cardRow(key);
      if (row && this.live(row.request_id)) continue;
      this.raising.add(key);
      try {
        const body = await this.cardBody(s);
        const r = await this.d.raiseCard(s.workspaceId, body);
        db.prepare(`INSERT OR REPLACE INTO prodwatch_cards (dedupe_id, source_id, request_id, card_id, raised_at, answered_at) VALUES (?, ?, ?, ?, ?, NULL)`).run(key, s.id, r.requestId, r.card, this.now());
        raised.push(s);
      } finally {
        this.raising.delete(key);
      }
    }
    return raised;
  }

  /** The card's request still stands (waiting, or answered): not cancelled or gone. */
  private live(requestId: string): boolean {
    const r = getRequest(requestId);
    return !!r && !(r.status === 'cancelled' && !r.chat?.chosen);
  }

  private async cardBody(s: DataSource): Promise<Record<string, unknown>> {
    const info = KINDS[s.kind];
    let link: string | null = null;
    if (info.toolkit && this.composio.key()) {
      try {
        if (!(await this.composio.isConnected(info.toolkit))) link = await this.composio.connect(info.toolkit);
      } catch {
        /* no link: the Connect button falls back to an API key */
      }
    }
    const seen = s.evidence.length ? `Seen in this repo: ${s.evidence.join('; ')}.` : '';
    return {
      question: `Connect ${info.title} to Prod watch?`,
      headline: `Shephrd found ${info.title} in this repo. Connect it so Prod watch can notice production problems?`,
      context: [seen, link ? `Sign in with Composio: ${link}` : '', 'Read-only. Not this one skips it for this Workspace; you can allow it again in Settings → Prod watch.'].filter(Boolean).join('\n'),
      choices: [
        { label: 'Connect', reply: `Connect ${info.title} (Prod watch)`, recommended: true },
        { label: 'Not this one', reply: `Not this one: ${info.title} (Prod watch)` },
      ],
    };
  }

  /** A decision's SSE `request` event: a pick on one of our cards runs its button. Anything else is ignored. */
  async onEvent(ev: ServerEvent): Promise<void> {
    if (ev.type !== 'request') return;
    const chat = ev.request.chat;
    if (chat?.kind !== 'decision' || !chat.chosen) return;
    const row = db.prepare(`SELECT * FROM prodwatch_cards WHERE request_id = ?`).get(ev.request.id) as CardRow | undefined;
    if (!row || row.answered_at !== null) return;
    db.prepare(`UPDATE prodwatch_cards SET answered_at = ? WHERE dedupe_id = ?`).run(this.now(), row.dedupe_id);
    const label = chat.choices?.find((c) => c.key === chat.chosen)?.label;
    const source = getSource(row.source_id);
    if (!source) return;
    try {
      if (label === 'Connect') await this.connect(source.id, 'auto');
      else if (label === 'Not this one') await this.decline(source.id);
    } catch (err) {
      await this.audit(label === 'Connect' ? 'connect' : 'decline', source, 'error', (err as Error).message);
    }
  }

  // ---- Actions

  async rescan(workspaceId: string): Promise<DataSource[]> {
    const ws = this.d.workspaces().find((w) => w.id === workspaceId);
    if (!ws) throw new ConnectError(404, `No Workspace ${workspaceId}`);
    if (ws.root && this.d.detect) this.d.detect(ws);
    await this.raiseCards(workspaceId);
    this.changed();
    return listSources(workspaceId);
  }

  private markConnected(s: DataSource, connection: DataSourceConnection): DataSource {
    const next = upsertSource({ ...s, status: 'connected', connection, error: null });
    this.closeCard(next, 'Connected.');
    this.changed();
    return next;
  }

  private closeCard(s: DataSource, reason: string) {
    const row = cardRow(dedupeId(s.workspaceId, s.kind));
    if (!row) return;
    try {
      this.d.resolveCard(s.workspaceId, row.card_id, reason);
    } catch {
      /* the card was already gone */
    }
  }

  /** `via: 'auto'` (the card's Connect): Composio when it's connected, else an API key. */
  async connect(id: string, via: 'composio' | 'secret' | 'auto'): Promise<ConnectResult> {
    const s = this.need(id);
    if (s.status === 'connected') return { source: s, connected: true };
    if (s.status === 'declined') throw new ConnectError(409, 'This source was declined: allow it again first.');
    const info = KINDS[s.kind];
    try {
      const result = await this.connectVia(s, info, via);
      // Waiting for a key is no connect yet: `finishKeys` writes the one row when the user saves it (or none if they never do).
      if (result.connected || result.link) await this.audit('connect', s, 'ok', result.connected ? `connected via ${result.source.connection?.via}` : 'sign-in link');
      return result;
    } catch (err) {
      await this.audit('connect', s, 'error', (err as Error).message);
      throw err;
    }
  }

  private async connectVia(s: DataSource, info: KindInfo, via: 'composio' | 'secret' | 'auto'): Promise<ConnectResult> {
    if (info.local) return { source: this.markConnected(s, { via: 'local', ref: null }), connected: true };
    let link: string | undefined;
    if (via !== 'secret' && info.toolkit && this.composio.key()) {
      try {
        if (await this.composio.isConnected(info.toolkit)) return { source: this.markConnected(s, { via: 'composio', ref: info.toolkit }), connected: true };
        if (via === 'composio' || !info.keys.length) link = await this.composio.connect(info.toolkit);
      } catch (err) {
        if (via === 'composio') throw new ConnectError(502, `Composio: ${redactPersonal((err as Error).message)}`);
      }
    }
    if (via === 'composio') {
      if (!info.toolkit) throw new ConnectError(400, `${info.title} can't be connected through Composio: use an API key.`);
      if (!this.composio.key()) throw new ConnectError(409, 'Composio is not set up: add its key in Settings → Apps.');
      return { source: s, connected: false, ...(link ? { link } : {}) };
    }
    if (!info.keys.length) {
      if (link) return { source: s, connected: false, link };
      throw new ConnectError(400, `${info.title} has no connection path yet.`);
    }
    return this.connectWithKeys(s, info);
  }

  private async connectWithKeys(s: DataSource, info: KindInfo): Promise<ConnectResult> {
    const missing = info.keys.filter((k) => !this.keyValue(k));
    if (!missing.length) return { source: this.markConnected(s, { via: 'secret', ref: info.keys[0]! }), connected: true };
    const open = this.inflightKeys.get(s.id);
    if (open) return { source: s, connected: false, secretRequests: open };
    if (!this.d.secretRequests) throw new ConnectError(409, 'Saving a key is not available here.');
    const ws = this.d.workspaces().find((w) => w.id === s.workspaceId);
    if (!ws) throw new ConnectError(404, `No Workspace ${s.workspaceId}`);
    const roots = allowedRoots(this.d.workspaces());
    const asked: { id: string; name: string }[] = [];
    for (const id of missing) {
      const spec = envSpec(id);
      const req = await this.requests.open(
        { workspace: ws, orchestrator: null, paneId: null, level: 'workspace' },
        { name: spec.writeName, why: `Prod watch reads ${info.title} on this server to notice production problems. The key stays in Shephrd's .env: no agent sees it.`, howTo: `1. Open your ${info.title} dashboard and create or copy a read-only key for production.\n2. Paste it below. It is saved to Shephrd's .env on this server.` },
        roots,
      );
      asked.push({ id: req.id, name: req.name });
    }
    this.inflightKeys.set(s.id, asked);
    void this.finishKeys(s, info, asked);
    return { source: s, connected: false, secretRequests: asked };
  }

  /** Waits for the user to save each key, then connects (a cancelled or timed-out request leaves the source detected). */
  private async finishKeys(s: DataSource, info: KindInfo, asked: { id: string }[]) {
    try {
      const outcomes = await Promise.all(asked.map((a) => waitFor(this.requests, a.id)));
      const cur = getSource(s.id);
      if (!cur || cur.status !== 'detected') return;
      if (outcomes.every((o) => o !== 'gone' && 'saved' in o) && info.keys.every((k) => this.keyValue(k))) {
        this.markConnected(cur, { via: 'secret', ref: info.keys[0]! });
        await this.audit('connect', cur, 'ok', 'connected via secret');
      }
    } catch (err) {
      await this.audit('connect', s, 'error', (err as Error).message);
    } finally {
      this.inflightKeys.delete(s.id);
    }
  }

  async decline(id: string): Promise<DataSource> {
    const s = this.need(id);
    if (s.status === 'connected') throw new ConnectError(409, 'Disconnect it first.');
    setSourceStatus(s.id, 'declined', null);
    this.closeCard(s, 'Not this one.');
    await this.audit('decline', s, 'ok', 'declined');
    this.changed();
    return this.need(id);
  }

  /** Declined → detected, and the card may come again. */
  async undecline(id: string): Promise<DataSource> {
    const s = this.need(id);
    if (s.status !== 'declined') throw new ConnectError(409, 'This source was not declined.');
    setSourceStatus(s.id, 'detected', null);
    dropCard(s.id);
    await this.audit('undecline', s, 'ok', 'allowed again');
    await this.raiseCards(s.workspaceId);
    this.changed();
    return this.need(id);
  }

  /** Connected (or errored) → detected; forgets the connection and what was learned, never the user's key. */
  async disconnect(id: string): Promise<DataSource> {
    const s = this.need(id);
    if (s.status !== 'connected' && s.status !== 'error') throw new ConnectError(409, 'This source is not connected.');
    upsertSource({ ...s, status: 'detected', connection: null, cursor: null, baseline: null, lastScanAt: null, error: null });
    dropCard(s.id);
    await this.audit('disconnect', s, 'ok', `was ${s.connection?.via ?? 'unconnected'}`);
    this.changed();
    return this.need(id);
  }
}
