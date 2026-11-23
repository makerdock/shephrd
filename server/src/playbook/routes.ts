import express, { type Response } from 'express';
import type { PlaybookEdit } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { PlaybookError, editPlaybook, onPlaybookChange, readPlaybookView, undoPlaybookChange } from './store.ts';

/**
 * `/playbook` routes (docs/API.md): read the playbook as one Workspace's agent sees it, edit it, undo a change. Every
 * recorded change (from here or from the agent's own tools) is pushed as a `playbook` ServerEvent.
 */
export function playbookRouter(fleet: Fleet) {
  const r = express.Router();
  onPlaybookChange((workspaceId) => fleet.emit('event', { type: 'playbook', workspaceId }));

  const fail = (res: Response, err: unknown) => {
    if (err instanceof PlaybookError) return void res.status(err.status).json({ error: err.message });
    res.status(500).json({ error: (err as Error).message });
  };
  const wsId = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

  r.get('/playbook', (req, res) => {
    try {
      res.json(readPlaybookView(wsId(req.query.workspaceId)));
    } catch (err) {
      fail(res, err);
    }
  });

  r.put('/playbook', (req, res) => {
    try {
      const body = req.body as PlaybookEdit;
      if ((body as { op?: string })?.op === 'undo') throw new PlaybookError(400, 'Use POST /api/playbook/undo to undo a change.');
      res.json(editPlaybook(body));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/playbook/undo', (req, res) => {
    try {
      const body = (req.body ?? {}) as { changeId?: unknown; workspaceId?: unknown };
      if (typeof body.changeId !== 'string' || !body.changeId) throw new PlaybookError(400, 'changeId is required.');
      res.json(undoPlaybookChange(body.changeId, 'user', body.workspaceId === undefined ? undefined : wsId(body.workspaceId)));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
