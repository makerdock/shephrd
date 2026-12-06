import express from 'express';
import { listAnomalies, getAnomaly } from './store.ts';
import { IssueError } from './issue.ts';
import { PipelineError, type ProdWatchPipeline } from './pipeline.ts';

/**
 * The anomaly action routes (docs/API.md "Prod watch"). All sit behind `http/guard.ts` (unchanged), Mac only: none is on
 * the phone's allowlist. Every change publishes the `prodwatch` SSE event (the pipeline's `publish`).
 *
 * - `GET /anomalies`: not dismissed, muted or resolved ones, newest first; `?all=1` includes those; `?workspace=<id>`.
 * - `POST /anomalies/:id/mute` `{forever?: boolean}`: 7 days, or for good.
 * - `POST /anomalies/:id/dismiss`.
 * - `POST /anomalies/:id/start-work`: the fix path, once (a second call returns the anomaly as it is); 409 `off` in mode
 *   `off`, 409 `not_triaged` before research delivered. See `pipeline.startWork`.
 * - `POST /anomalies/:id/open-issue`: opens the GitHub issue in the Workspace's own repo (issue.ts) and answers the anomaly.
 */
export function anomalyRouter(pipeline: ProdWatchPipeline) {
  const r = express.Router();
  const fail = (res: express.Response, err: unknown) => {
    if (err instanceof PipelineError) return void res.status(err.status).json({ error: err.code, message: err.message });
    if (err instanceof IssueError) return void res.status(err.status).json({ error: err.code, message: err.message });
    res.status(500).json({ error: (err as Error).message });
  };

  r.get('/anomalies', (req, res) => {
    const workspaceId = typeof req.query.workspace === 'string' ? req.query.workspace : undefined;
    res.json(listAnomalies({ ...(workspaceId ? { workspaceId } : {}), openOnly: req.query.all !== '1' }));
  });

  r.post('/anomalies/:id/mute', (req, res) => {
    try {
      res.json(pipeline.mute(req.params.id!, (req.body as { forever?: unknown } | undefined)?.forever === true));
    } catch (err) {
      fail(res, err);
    }
  });
  r.post('/anomalies/:id/dismiss', (req, res) => {
    try {
      res.json(pipeline.dismiss(req.params.id!));
    } catch (err) {
      fail(res, err);
    }
  });
  r.post('/anomalies/:id/start-work', (req, res) => {
    try {
      res.json(pipeline.startWork(req.params.id!));
    } catch (err) {
      fail(res, err);
    }
  });
  r.post('/anomalies/:id/open-issue', async (req, res) => {
    try {
      res.json(await pipeline.openIssue(req.params.id!));
    } catch (err) {
      fail(res, err);
    }
  });
  r.get('/anomalies/:id', (req, res) => {
    const a = getAnomaly(req.params.id!);
    if (!a) return void res.status(404).json({ error: 'not_found', message: `No anomaly ${req.params.id}` });
    res.json(a);
  });
  return r;
}
