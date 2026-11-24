import express, { type Response } from 'express';
import type { CallError } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { CallFailure, type Calls } from './calls.ts';

/**
 * The calls routes (docs/API.md "Calls"), mounted on the API router by the workspace-agent routes (which own the
 * Workspace agent, Needs-you and standup facts the calls reuse) and on the phone's LAN allowlist (lan/app.ts):
 *
 * - `POST /calls` `CallStartRequest` → 201 `CallSession` (with its one-time `clientSecret`), or `CallError`
 *   503 `no-key`, 502 `provider-error`, 404 `not-found`, 429 `budget` (today's spend cap is reached).
 * - `GET /calls/:id` → the `CallSession` without `clientSecret`; 404 unknown.
 * - `POST /calls/:id/tool` `CallToolRequest` → 200 `CallToolResult` (even when the tool failed); 404 unknown, 410 ended.
 * - `POST /calls/:id/resume` `CallResumeRequest` → 200 `CallSession` with a fresh `clientSecret` (the socket dropped);
 *   404 unknown, 410 ended or past its cap, 503 `no-key`, 502 `provider-error`.
 * - `POST /calls/:id/end` `CallEndRequest` → `CallEndResult`; 404 unknown.
 *
 * Errors never carry the API key: provider messages are scrubbed in `openai.ts`/`calls.ts`, and every JSON body goes
 * through the API router's `redactJsonBodies` too.
 */

function fail(res: Response, err: unknown) {
  if (err instanceof CallFailure) {
    const body: CallError = { error: err.code, message: err.message };
    return void res.status(err.status).json(body);
  }
  const body: CallError = { error: 'provider-error', message: redact(`Call failed: ${(err as Error).message ?? String(err)}`).slice(0, 300) };
  res.status(500).json(body);
}

export function callsRouter(calls: Calls) {
  const r = express.Router();

  r.post('/calls', async (req, res) => {
    try {
      res.status(201).json(await calls.start(req.body?.workspaceId, req.body?.topic));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/calls/:id', (req, res) => {
    try {
      res.json(calls.get(req.params.id));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/calls/:id/tool', async (req, res) => {
    try {
      res.json(await calls.tool(req.params.id, req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/calls/:id/resume', async (req, res) => {
    try {
      res.json(await calls.resume(req.params.id, req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/calls/:id/end', async (req, res) => {
    try {
      res.json(await calls.end(req.params.id, req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
