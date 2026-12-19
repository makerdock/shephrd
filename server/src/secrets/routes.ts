import express, { type NextFunction, type Request, type Response } from 'express';
import type { SecretAnswerResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { SecretError } from './envfile.ts';
import { INLINE_MS, MAX_FILE_BYTES, POLL_MS, pendingResult, allowedRoots, toolResult, type SecretRequests } from './requests.ts';

/**
 * `request_secret` (requests.ts, docs/API.md "Secret requests"). The plugin's MCP tool opens a request and long-polls it
 * on `/mcp/secret*` (localhost only, `X-Shephrd-Pane`, through `http/guard.ts`); the apps answer with
 * `POST /secrets/:id/answer`, which is also on the LAN allowlist, exact: it can only save or cancel the one open request
 * with that id, into the file the request already names. Its body holds the value, so nothing here logs a body, and no
 * reply carries the value.
 */

type FleetLike = Pick<Fleet, 'orchestratorOf' | 'workspaceOf' | 'refreshNow' | 'state'>;

function fail(res: Response, err: unknown) {
  if ((err as { type?: string }).type === 'entity.too.large') return void res.status(413).json({ error: 'the file is too large' });
  const status = err instanceof SecretError || err instanceof ScopeError ? err.status : 500;
  res.status(status).json({ error: (err as Error).message });
}

export function secretRouter(fleet: FleetLike, requests: SecretRequests) {
  const r = express.Router();
  requests.onChange = () => fleet.refreshNow();

  /** `{name, why, howTo, target?}` → `{id, name, path, replaces, pollMs, inlineMs}`; 400 a bad name/target, 403 a target outside the roots. */
  r.post('/mcp/secret', async (req: Request, res: Response) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      const c = resolveCaller(fleet as Fleet, typeof pane === 'string' ? pane : undefined);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const s = await requests.open(
        { workspace: c.workspace, orchestrator: c.orchestrator, paneId: c.paneId, level: c.level },
        { name: body.name, why: body.why, howTo: body.howTo, target: body.target, kind: body.kind, accept: body.accept },
        allowedRoots(fleet.state.workspaces),
      );
      res.json({ id: s.id, name: s.name, path: s.target, replaces: s.replaces, pollMs: POLL_MS, inlineMs: INLINE_MS });
    } catch (err) {
      fail(res, err);
    }
  });

  /** The tool waits (each poll ≤ 20 s, for `inlineMs` in all): `{pending}` after a while, `{result}` once the user saved or cancelled (never the value). */
  r.post('/mcp/secret/:id/poll', async (req, res) => {
    const out = await requests.wait(req.params.id);
    if (out === 'pending') return void res.json({ pending: true });
    res.json({ result: toolResult(out) });
  });

  /** The tool stops waiting: `{result}` if the user answered meanwhile, else `{pending: true, id, note}` and the card stays up until they do. */
  r.post('/mcp/secret/:id/detach', (req, res) => {
    const out = requests.detach(req.params.id);
    if (out === 'pending') return void res.json({ ...pendingResult(req.params.id) });
    res.json({ result: toolResult(out) });
  });

  r.post('/mcp/secret/:id/close', (req, res) => {
    requests.close(req.params.id);
    res.json({ ok: true });
  });

  /** `SecretAnswer` → `SecretAnswerResult`; 409 when it is no longer open, 400 a bad value, 403 an unsafe target. */
  r.post('/secrets/:id/answer', async (req, res) => {
    try {
      const out = await requests.answer(req.params.id, (req.body ?? {}) as Record<string, unknown>);
      const body: SecretAnswerResult = 'saved' in out ? { ok: true, saved: true, name: out.name, path: out.path, ...(out.serverSaved ? { serverSaved: true as const, note: out.note } : {}) } : { ok: true, cancelled: true, name: out.name };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * A file for a `file` card: the raw bytes as the body, `?filename=` its name. Refused before reading when
   * `Content-Length` is over the cap; the body parser stops at the cap too. 400 a wrong type, 413 too big, 409 not open.
   * The body is never logged or echoed.
   */
  r.post('/secrets/:id/file', (req, res, next) => {
    if (Number(req.headers['content-length'] ?? 0) > MAX_FILE_BYTES) return void res.status(413).json({ error: 'the file is too large' });
    next();
  }, express.raw({ type: () => true, limit: MAX_FILE_BYTES }), async (req, res) => {
    try {
      const filename = typeof req.query.filename === 'string' ? req.query.filename.slice(0, 200) : '';
      const out = await requests.answerFile(req.params.id, filename, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
      const body: SecretAnswerResult = 'saved' in out ? { ok: true, saved: true, name: out.name, path: out.path, ...(out.serverSaved ? { serverSaved: true as const, note: out.note } : {}) } : { ok: true, cancelled: true, name: out.name };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });
  // A body the parser refused (over the cap, aborted): answered here so nothing about it reaches a log.
  r.use('/secrets/:id/file', (err: unknown, _req: Request, res: Response, _next: NextFunction) => fail(res, err));

  return r;
}
