import express from 'express';
import type { Fleet } from '../fleet.ts';
import { markActed } from '../workspace-agent/phase.ts';
import { POLL_MS, PromptError, type PendingPrompts } from './pending.ts';

/**
 * Hook-captured prompts (pending.ts, docs/API.md "Pending prompts"). The plugin's `prompt.mjs` hook uses the
 * `/hooks/claude/prompt*` routes (localhost only, `X-Shephrd-Pane`); the apps answer with `POST /prompts/:id/answer`,
 * which is also on the LAN allowlist, exact: it can only answer the one prompt with that id while its hook is still
 * waiting, and it never sends keys to a pane.
 */
export function promptRouter(fleet: Fleet, pending: PendingPrompts) {
  const r = express.Router();
  pending.onChange = () => fleet.refreshNow();
  fleet.pendingPrompt = (panes) => pending.forPanes(panes);

  r.post('/hooks/claude/prompt', (req, res) => {
    const pane = req.headers['x-shephrd-pane'];
    if (typeof pane !== 'string' || !pane) return void res.status(400).json({ error: 'X-Shephrd-Pane is required' });
    // Only a pane Shephrd shows (a Project, Session, Worker or herdr Workspace agent) gets a card; any other Claude
    // Code in herdr keeps its terminal prompt, with no wait.
    if (!fleet.orchestratorOf(pane)) return void res.json({ id: null });
    const wait = Number(req.body?.waitSeconds);
    const waitMs = Number.isFinite(wait) && wait > 0 ? Math.min(wait, 3600) * 1000 : 300_000;
    const p = pending.open(req.body?.input ?? {}, pane, waitMs);
    res.json({ id: p?.id ?? null, pollMs: POLL_MS });
  });

  r.post('/hooks/claude/prompt/:id/poll', async (req, res) => {
    const out = await pending.poll(req.params.id);
    if (out === 'pending' || out === 'gone') return void res.json({ [out]: true });
    res.json({ resolution: out });
  });

  r.post('/hooks/claude/prompt/:id/close', (req, res) => {
    pending.close(req.params.id);
    res.json({ ok: true });
  });

  /** `PendingPromptAnswer` → `{ok, kind}` once the Session's hook took the answer; 404 unknown, 409 gone, 400 a bad answer. */
  r.post('/prompts/:id/answer', async (req, res) => {
    const p = pending.get(req.params.id);
    if (!p) return void res.status(409).json({ error: 'This prompt is no longer waiting: it was answered in the terminal, timed out, or was interrupted.' });
    try {
      const out = await pending.answer(req.params.id, req.body ?? {});
      const o = fleet.orchestratorOf(p.paneId);
      if (o) markActed(o.id);
      res.json({ ok: true, kind: out.resolution.kind });
    } catch (err) {
      res.status(err instanceof PromptError ? err.status : 500).json({ error: (err as Error).message });
    }
  });

  return r;
}
