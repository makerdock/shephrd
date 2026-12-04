import express, { type NextFunction, type Request, type Response } from 'express';
import type { MigrationStorage, MigrationUploadRefused } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { redact } from '../redact.ts';
import { exportHost, jobHost, openWorkspaces, placesOf } from './host.ts';
import { Exports, MoveError } from './exports.ts';
import { inventory } from './inventory.ts';
import { BadChecksum, Jobs, UploadRefused } from './jobs.ts';
import { CHUNK_BYTES } from './manifest.ts';

/**
 * Moving Workspaces between machines (docs/API.md "Moving Workspaces"; the contract is in packages/shared
 * `migration.ts`). Full-scope devices and loopback only: not on the phone's allowlist. Mounted after the JSON parser, so
 * a chunk is any content type but JSON.
 */

export interface MigrationServices {
  exports: Exports;
  jobs: Jobs;
  inventory: () => Promise<unknown>;
  storage: () => Promise<MigrationStorage>;
}

function fail(res: Response, err: unknown) {
  if (err instanceof UploadRefused) return void res.status(409).json({ error: err.message, ...err.upload } satisfies MigrationUploadRefused);
  if (err instanceof BadChecksum) return void res.status(422).json({ error: err.message, stored: 0, complete: false, problem: err.problem } satisfies MigrationUploadRefused);
  if (err instanceof MoveError) return void res.status(err.status).json({ error: err.message });
  console.error('[machine-move]', redact((err as Error)?.stack ?? String(err)));
  res.status(500).json({ error: redact((err as Error)?.message ?? 'Something went wrong.') });
}

const offsetOf = (req: Request): number => {
  const raw = req.query.offset ?? '0';
  if (typeof raw !== 'string' || !/^\d{1,15}$/.test(raw)) throw new MoveError(400, 'offset must be a whole number.');
  return Number(raw);
};

const notJson = (req: Request, res: Response, next: NextFunction) => {
  if (/json/i.test(req.headers['content-type'] ?? '')) return void res.status(415).json({ error: 'Send the bytes as application/octet-stream.' });
  next();
};
const raw = express.raw({ type: () => true, limit: CHUNK_BYTES });
const body = (req: Request): Buffer => (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));

function sendChunk(res: Response, chunk: Buffer) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).type('application/octet-stream').send(chunk);
}

export function migrationRoutes(s: MigrationServices) {
  const r = express.Router();
  const on = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      fail(res, err);
    }
  };
  const id = (req: Request) => String(req.params.id);

  r.get('/migration/inventory', on(async (_q, res) => res.json(await s.inventory())));
  r.get('/migration/storage', on(async (_q, res) => res.json(await s.storage())));

  r.post('/migration/exports', on((req, res) => res.status(202).json(s.exports.start((req.body as { workspaceIds?: unknown } | undefined)?.workspaceIds))));
  r.get('/migration/exports', on((_q, res) => res.json(s.exports.list())));
  r.get('/migration/exports/:id', on((req, res) => res.json(s.exports.get(id(req)))));
  r.get('/migration/exports/:id/manifest', on(async (req, res) => sendChunk(res, await s.exports.manifestChunk(id(req), offsetOf(req)))));
  r.get('/migration/exports/:id/blobs/:sha256', on(async (req, res) => sendChunk(res, await s.exports.blobChunk(id(req), String(req.params.sha256), offsetOf(req)))));
  r.post('/migration/exports/:id/recheck', on(async (req, res) => res.json(await s.exports.recheck(id(req)))));
  r.post('/migration/exports/:id/receipt', on(async (req, res) => res.json(await s.exports.receive(id(req), req.body))));
  r.delete('/migration/exports/:id', on((req, res) => res.json(s.exports.remove(id(req)))));

  r.post('/migration/jobs', on(async (req, res) => res.status(202).json(await s.jobs.create(req.body))));
  r.get('/migration/jobs', on((_q, res) => res.json(s.jobs.list())));
  r.get('/migration/jobs/:id', on((req, res) => res.json(s.jobs.get(id(req)))));
  r.put('/migration/jobs/:id/manifest', notJson, raw, on(async (req, res) => res.json(await s.jobs.putManifest(id(req), offsetOf(req), body(req)))));
  r.put('/migration/jobs/:id/blobs/:sha256', notJson, raw, on(async (req, res) => res.json(await s.jobs.putBlob(id(req), String(req.params.sha256), offsetOf(req), body(req)))));
  for (const action of ['start', 'retry', 'pause', 'cancel', 'assist'] as const) r.post(`/migration/jobs/:id/${action}`, on(async (req, res) => res.json(await s.jobs[action](id(req)))));

  // A chunk over the limit, before any route has seen it.
  r.use('/migration', (err: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (err.status !== 413) return next(err);
    res.status(413).json({ error: 'A chunk is at most 4 MB.' });
  });
  return r;
}

/** The server's own: its stores, and what was under way when it last stopped, once herdr has answered. */
export function migrationRouter(fleet: Fleet) {
  const out = jobHost(fleet);
  const exportsHere = new Exports(exportHost(fleet));
  const jobs = new Jobs(out);
  const begin = () => {
    exportsHere.resume();
    jobs.resume();
  };
  const wait = setInterval(() => {
    if (!fleet.state.herdrConnected) return;
    clearInterval(wait);
    begin();
  }, 1000);
  wait.unref();
  return migrationRoutes({ exports: exportsHere, jobs, inventory: () => inventory(openWorkspaces(fleet), placesOf), storage: out.storage });
}
