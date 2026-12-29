import express from 'express';
import type { ActionItemResult, ServerEvent, WisprIngestResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { readEnvFile } from '../secrets/env.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { askHaiku } from '../workspace-agent/cheap-model.ts';
import { getRequest, newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { extractPrompt, readExtract, type Extractor } from './extract.ts';
import { ActionItems, requestText, workPrompt, type RequestLookup } from './service.ts';
import { readIngest } from './sources/wispr.ts';
import { SqliteActionItemStore, type ActionItemStore } from './store.ts';

/**
 * The Overview's Action items card (docs/API.md "Action items"). Read-only on Granola and Wispr; the writes here only
 * touch Shephrd (marks, the ledger, a message to the Workspace agent).
 * - `GET /action-items`: the list; starts a Granola read in the background when it is older than 15 min (SSE `action-items`).
 * - `POST /action-items/refresh`: waits up to ~25 s for a Granola read (at most one a minute).
 * - `POST /action-items/items/:id/work {workspaceId}` / `.../dismiss`: like the Slack card.
 * - `POST /action-items/wispr/ingest`: the Mac app's Wispr reader (or a data export) posts dictations. Not for phones: it
 *   is not on their allowlist (`lan/app.ts`). A full-scope device could reach it, but the Mac app only posts to its own server.
 */

/** The card's events carry private to-dos, and its routes are closed to a phone-scope device: so is its part of `/events`. */
export const hiddenFromDevice = (ev: ServerEvent, device: { scope?: string } | undefined): boolean => ev.type === 'action-items' && !!device && device.scope !== 'full';

export const extractWithHaiku: Extractor = async (text, ctx) => {
  try {
    return readExtract(await askHaiku(extractPrompt(text, ctx.source, ctx.title)));
  } catch (err) {
    console.error('[action-items] model call failed:', (err as Error).message.slice(0, 200));
    return null;
  }
};

const ledgerLookup: RequestLookup = (id) => {
  const r = getRequest(id);
  if (!r) return null;
  const s = r.sessions[0];
  return { status: r.status, orchestratorId: s?.orchestratorId ?? null, paneId: s?.paneId ?? null, sessionLabel: s?.label ?? null };
};

/** `GRANOLA_API_KEY` from the server's env, then from `~/.shephrd/.env` (where `request_secret` and the app write it). */
export const granolaKeyFromEnv = (): string | null => process.env.GRANOLA_API_KEY?.trim() || readEnvFile(['GRANOLA_API_KEY']).GRANOLA_API_KEY?.trim() || null;

export interface ActionItemRouterDeps {
  store?: ActionItemStore;
  extract?: Extractor;
  granolaKey?: () => string | null;
  fetch?: typeof fetch;
  /** The clock (tests pin it, so dated fixtures don't age out of the 14-day window). */
  now?: () => number;
}

export function actionItemsRouter(fleet: Fleet, deps: ActionItemRouterDeps = {}) {
  const r = express.Router();
  const items = new ActionItems({
    store: deps.store ?? new SqliteActionItemStore(),
    extract: deps.extract ?? extractWithHaiku,
    granolaKey: deps.granolaKey ?? granolaKeyFromEnv,
    fetch: deps.fetch,
    now: deps.now,
    request: ledgerLookup,
    emit: (summary) => fleet.emit('event', { type: 'action-items', summary } satisfies ServerEvent),
  });
  items.start();
  fleet.on('event', (ev: ServerEvent) => {
    if (ev.type === 'request' && items.carries(ev.request.id)) items.changed();
  });

  r.get('/action-items', (_req, res) => {
    if (items.stale()) void items.refresh();
    res.json(items.current());
  });

  r.post('/action-items/refresh', async (_req, res) => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([items.refresh(), new Promise<void>((done) => (timer = setTimeout(done, 25_000)))]);
    clearTimeout(timer);
    res.json(items.current());
  });

  r.post('/action-items/items/:id/work', (req, res) => {
    const workspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : '';
    const ws = fleet.state.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return void res.status(404).json({ error: 'No such Workspace' });
    const item = items.item(req.params.id);
    if (!item) return void res.status(404).json({ error: 'That action item is no longer on the card. Refresh and try again.' });
    const served = items.current().items.find((i) => i.id === item.id);
    if (served?.work) return void res.json({ ok: true, requestId: served.work.requestId, summary: items.current() } satisfies ActionItemResult);
    if (!fleet.sendToWorkspaceAgent) return void res.status(503).json({ error: 'The Workspace agent is not running in this server' });
    const request = newRequest(ws.id, requestText(item), null);
    try {
      fleet.sendToWorkspaceAgent(ws.id, systemTurn('shephrd', workPrompt(item, request.id)));
    } catch (err) {
      saveRequest({ ...request, status: 'cancelled' });
      return void res.status(409).json({ error: (err as Error).message });
    }
    fleet.emit('event', { type: 'request', request } satisfies ServerEvent);
    res.json({ ok: true, requestId: request.id, summary: items.worked(item.id, ws.id, request.id)! } satisfies ActionItemResult);
  });

  r.post('/action-items/items/:id/dismiss', (req, res) => {
    const summary = items.dismiss(req.params.id);
    if (!summary) return void res.status(404).json({ error: 'That action item is no longer on the card' });
    res.json({ ok: true, summary } satisfies ActionItemResult);
  });

  r.post('/action-items/wispr/ingest', async (req, res) => {
    const read = readIngest(req.body);
    if ('error' in read) return void res.status(400).json({ error: read.error });
    try {
      res.json((await items.ingestWispr(read.entries)) satisfies WisprIngestResult);
    } catch (err) {
      res.status(500).json({ error: (err as Error).message.slice(0, 200) });
    }
  });

  return r;
}
