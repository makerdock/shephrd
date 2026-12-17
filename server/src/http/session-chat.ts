import express, { type Response } from 'express';
import type { ChannelContent, Orchestrator, SessionChat } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { HerdrError } from '../herdr/client.ts';
import { promptPane } from '../cloud/prompt.ts';
import { addPost } from '../feed/store.ts';
import { pageOf, pageQuery } from '../transcripts/page.ts';
import { closedContent, closedOne, legacyRecord } from '../workspace-agent/archive.ts';
import { recordsFor } from '../store/session-records.ts';
import { markActed } from '../workspace-agent/phase.ts';
import { replyToDecision } from '../workspace-agent/chat-ask.ts';
import { ChipError, hasChips, withCanvasChips } from '../canvases/chips.ts';
import { UploadError, attachmentPaths, withAttachments } from '../uploads/uploads.ts';
import { logSendFailure } from '../devlog/request-log.ts';
import { claimClientId, clientIdOf, releaseClientId } from './client-ids.ts';

/**
 * A Session's own chat, for the todo list's "open the Session" on the Mac and the iPhone: read its Lead agent's
 * transcript, message it, and read a closed one's transcript. Scoped to a Session or Project tab's Lead pane (never a
 * Worker, a raw pane id or the Workspace agent's tab), so the LAN can allow these without `/agents/:paneId/*`.
 */

function fail(res: Response, err: unknown) {
  const status = err instanceof HerdrError && err.code === 'socket' ? 503 : 500;
  res.status(status).json({ error: (err as Error).message });
}

/** A live Session or Project tab by id; the Workspace agent's own tab is not one. */
function sessionTab(fleet: Fleet, id: string): Orchestrator | undefined {
  return fleet.orchestrators().find((o) => o.id === id && o.level !== 'workspace');
}

/**
 * Types `text` into an Orchestrator's Lead agent and logs it in the Group chat as yours (`/orchestrators/:id/message`).
 * `answersDecision: false` (the PR viewer's comments, workspace-agent/pr-review.ts) keeps it from answering a decision
 * the Session asked: it is about the PR, not a reply.
 */
export async function messageLead(fleet: Fleet, o: Orchestrator, text: string, opts: { answersDecision?: boolean } = {}): Promise<void> {
  await promptPane(o.leadPaneId, text);
  // A reply in the Session's own chat answers a decision it asked, in your own words or a tapped choice (chat-ask.ts).
  if (opts.answersDecision !== false) replyToDecision(fleet, o.workspaceId, text, o.leadPaneId, o.level === 'project');
  markActed(o.id);
  const post = addPost({ workspaceId: o.workspaceId, kind: 'message', paneId: o.leadPaneId, orchestratorId: o.id, author: 'You', role: 'you', text, detail: null });
  fleet.emit('event', { type: 'feed', post });
}

/** `?limit=&before=` applied to a transcript; a terminal screen is returned as is. */
function paged(content: ChannelContent, query: Record<string, unknown>): ChannelContent {
  const page = pageQuery(query);
  return page && content.mode === 'transcript' ? { ...content, ...pageOf(content.messages, page) } : content;
}

export function sessionChatRouter(fleet: Fleet) {
  const r = express.Router();

  /** `SessionChat`: the Lead's transcript (paged like `/agents/:paneId/content`); live through `messages` for `paneId`. */
  r.get('/sessions/:id/chat', async (req, res) => {
    const o = sessionTab(fleet, req.params.id);
    if (!o) return void res.status(404).json({ error: 'Session not found' });
    try {
      const content = await fleet.content(o.leadPaneId);
      if (!content) return void res.status(404).json({ error: 'agent not found' });
      const body: SessionChat = { paneId: o.leadPaneId, ...paged(content, req.query) };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * `{text, attachments?}` → `{ok}`: a message to the Session's Lead agent, as the Mac's composer sends it. `attachments`
   * are uploads from the Session's Workspace (uploads.ts); their paths follow the text, one per line.
   */
  r.post('/sessions/:id/messages', async (req, res) => {
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const hasAttachments = (Array.isArray(req.body?.attachments) && req.body.attachments.length > 0) || hasChips(req.body?.canvasChips);
    if (!text && !hasAttachments) return void res.status(400).json({ error: 'text is required' });
    const o = sessionTab(fleet, req.params.id);
    if (!o) return void res.status(404).json({ error: 'Session not found' });
    let images: string[];
    try {
      images = attachmentPaths(o.workspaceId, req.body?.attachments);
    } catch (err) {
      return void res.status(err instanceof UploadError ? err.status : 400).json({ error: (err as Error).message });
    }
    let body = text;
    try {
      const chips = await withCanvasChips(o.workspaceId, text, req.body?.canvasChips);
      body = chips.text;
      images = [...images, ...chips.images];
    } catch (err) {
      return void res.status(err instanceof ChipError || err instanceof UploadError ? err.status : 500).json({ error: (err as Error).message });
    }
    // Retry of a message that did go through: answer as sent, don't send it twice (client-ids.ts).
    const clientId = clientIdOf(req.body);
    const scope = `session:${o.id}`;
    if (!claimClientId(scope, clientId)) return void res.json({ ok: true, duplicate: true });
    try {
      await messageLead(fleet, o, withAttachments(body, images));
      res.json({ ok: true });
    } catch (err) {
      releaseClientId(scope, clientId);
      logSendFailure(`session ${o.id}`, (err as Error).message);
      fail(res, err);
    }
  });

  /**
   * Names for the chat's Session rows: `?ids=w1:t64,cs_1a2b` (tab ids or closed-session ids) → `{records: {<id>: SessionRecord}}`.
   * A Session closed before records existed is answered from its closed-session row; an unknown id is left out.
   */
  r.get('/session-records', (req, res) => {
    const ids = String(req.query.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 100);
    res.json({ records: recordsFor(ids, legacyRecord) });
  });

  /** One closed Session by id: the Session tracker opens one past the cap of `Workspace.closedSessions` with it. */
  r.get('/closed-sessions/:id', (req, res) => {
    const closed = closedOne(req.params.id);
    if (!closed) return void res.status(404).json({ error: 'That Session is not in the closed list any more.' });
    res.json(closed);
  });

  /** A closed Session's transcript, read-only (`ChannelContent`, paged). 404 for an unknown id or no transcript on disk. */
  r.get('/closed-sessions/:id/content', async (req, res) => {
    try {
      const content = await closedContent(req.params.id);
      if (!content) return void res.status(404).json({ error: 'No transcript for this closed Session' });
      res.json(paged(content, req.query));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
