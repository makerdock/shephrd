import express from 'express';
import type { ServerEvent, SlackItemResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { composio as defaultComposio, type Composio } from '../composio/service.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { askHaiku } from '../workspace-agent/cheap-model.ts';
import { getRequest, newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { describeCandidates, readTriage, requestText, SlackSummaries, triagePrompt, workPrompt, type RequestLookup, type TriageMarks, type Triager } from './summary.ts';
import { SqliteTriageMarks } from './triage-store.ts';

/**
 * The Overview's Slack card (docs/API.md "Slack summary"), localhost and the LAN allowlist (the phone). Read-only on
 * Slack's side; the writes here only touch Shephrd (marks, the ledger, a message to the Workspace agent):
 * - `GET /slack-summary`: the cached triage list; starts a refresh in the background when it is older than 15 min (the
 *   `slack-summary` SSE event carries the result).
 * - `POST /slack-summary/refresh`: the Refresh button. Waits up to ~25 s for the read, then answers with what's
 *   there (`refreshing: true` if it is still going). At most one read a minute, however often it is pressed.
 * - `POST /slack-summary/items/:id/work {workspaceId}`: "Work on it". Opens a ledger request and sends it to that
 *   Workspace's agent as a new request (the Slack text, the permalink, who asked); the item then shows in progress.
 * - `POST /slack-summary/items/:id/dismiss`: hides the item for good.
 */

/** One tool-less Haiku turn for the whole triage (`cheap-model.ts`, like the standups). Null on any failure. */
export const triageWithHaiku: Triager = async (messages, context, me) => {
  const d = describeCandidates(messages, context);
  try {
    return readTriage(await askHaiku(triagePrompt(d.text, me)), d.refs);
  } catch (err) {
    console.error('[slack-summary] model call failed:', (err as Error).message.slice(0, 200));
    return null;
  }
};

/** A request's live state for the card: its status and the Session it went to, if any. */
export const ledgerLookup: RequestLookup = (id) => {
  const r = getRequest(id);
  if (!r) return null;
  const s = r.sessions[0];
  return { status: r.status, orchestratorId: s?.orchestratorId ?? null, paneId: s?.paneId ?? null, sessionLabel: s?.label ?? null };
};

/** What the router reads Slack and keeps marks with (tests pass fakes). */
export interface SlackRouterDeps {
  svc?: Pick<Composio, 'key' | 'isConnected' | 'execute'>;
  marks?: TriageMarks;
  triage?: Triager;
}

export function slackSummaryRouter(fleet: Fleet, deps: SlackRouterDeps = {}) {
  const r = express.Router();
  const svc = deps.svc ?? defaultComposio;
  const summaries = new SlackSummaries({
    configured: () => !!svc.key(),
    connected: () => svc.isConnected('slack'),
    execute: (slug, args) => svc.execute(slug, args),
    triage: deps.triage ?? triageWithHaiku,
    marks: deps.marks ?? new SqliteTriageMarks(),
    request: ledgerLookup,
    emit: (summary) => fleet.emit('event', { type: 'slack-summary', summary } satisfies ServerEvent),
  });
  summaries.start();
  // A request "Work on it" opened moved (a Session started, a PR merged): the card's "in progress" follows it.
  fleet.on('event', (ev: ServerEvent) => {
    if (ev.type === 'request' && summaries.carries(ev.request.id)) summaries.changed();
  });

  r.get('/slack-summary', (_req, res) => {
    if (summaries.stale()) void summaries.refresh();
    res.json(summaries.current());
  });

  r.post('/slack-summary/refresh', async (_req, res) => {
    let timer: NodeJS.Timeout | undefined;
    const pending = summaries.refresh();
    await Promise.race([pending, new Promise<void>((done) => (timer = setTimeout(done, 25_000)))]);
    clearTimeout(timer);
    res.json(summaries.current());
  });

  r.post('/slack-summary/items/:id/work', (req, res) => {
    const workspaceId = typeof req.body?.workspaceId === 'string' ? req.body.workspaceId : '';
    const ws = fleet.state.workspaces.find((w) => w.id === workspaceId);
    if (!ws) return void res.status(404).json({ error: 'No such Workspace' });
    const item = summaries.item(req.params.id);
    if (!item) return void res.status(404).json({ error: 'That Slack item is no longer on the card. Refresh and try again.' });
    // Already handed over: answer with that request rather than sending it twice.
    const served = summaries.current().items.find((i) => i.id === item.id);
    if (served?.work) return void res.json({ ok: true, requestId: served.work.requestId, summary: summaries.current() } satisfies SlackItemResult);
    if (!fleet.sendToWorkspaceAgent) return void res.status(503).json({ error: 'The Workspace agent is not running in this server' });
    const request = newRequest(ws.id, requestText(item), null);
    try {
      fleet.sendToWorkspaceAgent(ws.id, systemTurn('shephrd', workPrompt(item, request.id)));
    } catch (err) {
      saveRequest({ ...request, status: 'cancelled' });
      return void res.status(409).json({ error: (err as Error).message });
    }
    fleet.emit('event', { type: 'request', request } satisfies ServerEvent);
    const summary = summaries.worked(item.id, ws.id, request.id)!;
    res.json({ ok: true, requestId: request.id, summary } satisfies SlackItemResult);
  });

  r.post('/slack-summary/items/:id/dismiss', (req, res) => {
    const summary = summaries.dismiss(req.params.id);
    if (!summary) return void res.status(404).json({ error: 'That Slack item is no longer on the card' });
    res.json({ ok: true, summary } satisfies SlackItemResult);
  });

  return r;
}
