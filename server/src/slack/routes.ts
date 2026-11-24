import express from 'express';
import type { ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { composio as defaultComposio, type Composio } from '../composio/service.ts';
import { askHaiku } from '../workspace-agent/cheap-model.ts';
import { describeGroups, readWords, SlackSummaries, summaryPrompt, type Summarizer } from './summary.ts';

/**
 * The Overview's Slack summary (docs/API.md "Slack summary"), read-only, localhost and the LAN allowlist (the phone):
 * - `GET /slack-summary`: the cached summary; starts a refresh in the background when it is older than 15 min (the
 *   `slack-summary` SSE event carries the result).
 * - `POST /slack-summary/refresh`: the Refresh button. Waits up to ~25 s for the read, then answers with what's
 *   there (`refreshing: true` if it is still going). At most one read a minute, however often it is pressed.
 */

/** One tool-less Haiku turn for the whole summary (`cheap-model.ts`, like the standups). Null on any failure. */
export const summarizeWithHaiku: Summarizer = async (groups) => {
  const d = describeGroups(groups);
  try {
    return readWords(await askHaiku(summaryPrompt(d.text)), d.refs, d.gids);
  } catch (err) {
    console.error('[slack-summary] model call failed:', (err as Error).message.slice(0, 200));
    return null;
  }
};

export function slackSummaryRouter(fleet: Fleet, svc: Composio = defaultComposio) {
  const r = express.Router();
  const summaries = new SlackSummaries({
    configured: () => !!svc.key(),
    connected: () => svc.isConnected('slack'),
    execute: (slug, args) => svc.execute(slug, args),
    summarize: summarizeWithHaiku,
    emit: (summary) => fleet.emit('event', { type: 'slack-summary', summary } satisfies ServerEvent),
  });
  summaries.start();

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

  return r;
}
