import express from 'express';
import type { TakeoverClaim, TakeoverEvent } from '@shephrd/shared';
import { HerdrError } from '../herdr/client.ts';
import { cloud } from '../cloud/session.ts';
import type { BoxProvider } from '../cloud/provider.ts';
import { Lease, LeaseError } from './lease.ts';
import type { Screen } from './screen.ts';
import { sourceFor, type TerminalSource } from './sources.ts';

export const MAX_INPUT = 64 * 1024;
const FAILS_BEFORE_CLOSE = 4;

interface Viewer {
  res: express.Response;
  client: string;
}

/** One pane's takeover: its source, its lease and the viewers, polled only while someone watches. */
class Hub {
  readonly lease = new Lease();
  readonly viewers = new Set<Viewer>();
  private seq = 0;
  private frame: Extract<TakeoverEvent, { type: 'screen' }> | null = null;
  private key = '';
  private timer: NodeJS.Timeout | null = null;
  private fails = 0;
  private writes: Promise<unknown> = Promise.resolve();
  closed = false;

  readonly paneId: string;
  readonly source: TerminalSource;
  private readonly onEmpty: () => void;

  constructor(paneId: string, source: TerminalSource, onEmpty: () => void) {
    this.paneId = paneId;
    this.source = source;
    this.onEmpty = onEmpty;
  }

  hello(): TakeoverEvent {
    return { type: 'hello', paneId: this.paneId, runner: this.source.runner, writer: this.lease.writer() };
  }

  send(ev: TakeoverEvent) {
    // Raw frames, like the Terminal tab: the owner's own terminal, and redacting it would hide what they came to see.
    for (const v of this.viewers) v.res.write(`data: ${JSON.stringify(ev)}\n\n`);
  }

  add(v: Viewer) {
    this.viewers.add(v);
    v.res.write(`data: ${JSON.stringify(this.hello())}\n\n`);
    if (this.frame) v.res.write(`data: ${JSON.stringify(this.frame)}\n\n`);
    this.sweep();
    this.schedule(0);
  }

  remove(v: Viewer) {
    this.viewers.delete(v);
    this.sweep();
    if (this.viewers.size === 0) this.stop();
  }

  /** Lapse an idle or abandoned lease and say so. */
  sweep() {
    const holding = [...this.viewers].some((v) => v.client === this.lease.writer().holder);
    if (this.lease.tick(holding, Date.now())) this.send({ type: 'writer', writer: this.lease.writer(), reason: 'expired' });
  }

  schedule(ms: number) {
    if (this.closed || this.viewers.size === 0) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms);
  }

  private async poll() {
    this.timer = null;
    let screen: Screen;
    try {
      screen = await this.source.read();
      this.fails = 0;
    } catch (err) {
      if (++this.fails >= FAILS_BEFORE_CLOSE) return this.close(`can't read this terminal: ${(err as Error).message}`);
      return this.schedule(this.source.pollMs * 2);
    }
    const key = JSON.stringify([screen.cols, screen.rows, screen.cursor, screen.lines]);
    if (key !== this.key) {
      this.key = key;
      this.frame = { type: 'screen', seq: ++this.seq, cols: screen.cols, rows: screen.rows, cursor: screen.cursor, lines: screen.lines };
      this.send(this.frame);
    }
    this.sweep();
    this.schedule(this.source.pollMs);
  }

  /** Bytes to the terminal, in order, then a fresh read soon so the echo shows. */
  write(bytes: Buffer): Promise<void> {
    const run = this.writes.then(() => this.source.write(bytes));
    this.writes = run.catch(() => {});
    return run.then(() => this.schedule(60));
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.onEmpty();
  }

  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.send({ type: 'closed', reason });
    for (const v of this.viewers) v.res.end();
    this.viewers.clear();
    this.stop();
  }
}

export interface TakeoverDeps {
  source?: (paneId: string) => Promise<TerminalSource>;
  provider?: () => BoxProvider;
  /** The user typed into this pane: it is its turn now. */
  acted?: (paneId: string) => void;
}

/**
 * `/api/agents/:paneId/takeover*` (docs/API.md "Take over"): drive a Session's real terminal. Mounted inside `apiRouter`,
 * so it sits behind exactly what every route does (the localhost guard; over the LAN a full-scope device only, it is not
 * on `LAN_ALLOWLIST`). On top of that:
 *
 * - An agent can't use it: a request carrying `X-Shephrd-Pane` (every agent's MCP and hook call does) is refused, so a
 *   Session can't type into another Session's terminal through here. Only the app, which sends no pane, may.
 * - Looking (the stream) is open to any number of windows; typing needs the one writer lease (`lease.ts`).
 */
export function takeoverRouter(deps: TakeoverDeps = {}) {
  const r = express.Router();
  const hubs = new Map<string, Hub>();
  const sourceOf = deps.source ?? ((paneId: string) => sourceFor(paneId, deps.provider ?? (() => cloud().boxes.provider)));

  const owner: express.RequestHandler = (req, res, next) => {
    if (req.headers['x-shephrd-pane']) return void res.status(403).json({ error: "taking over a terminal is for the app's user, not for agents" });
    next();
  };

  async function hubOf(paneId: string): Promise<Hub> {
    const have = hubs.get(paneId);
    if (have && !have.closed) return have;
    const source = await sourceOf(paneId);
    // The last viewer leaving ends the hub, and its lease with it: the app claims again when it reconnects.
    const hub = new Hub(paneId, source, () => hubs.delete(paneId));
    hubs.set(paneId, hub);
    return hub;
  }

  const handle = (fn: (req: express.Request, res: express.Response) => Promise<void>): express.RequestHandler => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof LeaseError) return void res.status(err.status).json({ error: err.message, ...(err.holder ? { writer: err.holder } : {}) });
      if (err instanceof HerdrError) return void res.status(err.code === 'socket' ? 503 : 404).json({ error: err.message, code: err.code });
      res.status(502).json({ error: (err as Error).message });
    }
  };

  r.get('/agents/:paneId/takeover/stream', owner, handle(async (req, res) => {
    const hub = await hubOf(String(req.params.paneId));
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const v: Viewer = { res, client: String(req.query.client ?? '').slice(0, 80) };
    hub.add(v);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      hub.remove(v);
    });
  }));

  r.post('/agents/:paneId/takeover', owner, handle(async (req, res) => {
    const hub = await hubOf(String(req.params.paneId));
    const { lease, reason } = hub.lease.claim(String(req.body?.clientId ?? ''), req.body?.force === true, Date.now());
    console.log(`takeover: ${reason} ${hub.paneId}`);
    hub.send({ type: 'writer', writer: hub.lease.writer(), reason });
    const body: TakeoverClaim = { lease, writer: hub.lease.writer() };
    res.status(201).json(body);
  }));

  r.post('/agents/:paneId/takeover/input', owner, handle(async (req, res) => {
    const hub = hubs.get(String(req.params.paneId));
    if (!hub || hub.closed) throw new LeaseError(409, 'nobody is in control: take over first');
    hub.lease.check(req.body?.lease, Date.now());
    const data = req.body?.data;
    if (typeof data !== 'string' || data.length > Math.ceil((MAX_INPUT * 4) / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new LeaseError(400, `data must be base64 of at most ${MAX_INPUT} bytes`);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_INPUT) throw new LeaseError(400, `data must be base64 of 1–${MAX_INPUT} bytes`);
    await hub.write(bytes);
    deps.acted?.(hub.paneId);
    res.json({ ok: true });
  }));

  r.post('/agents/:paneId/takeover/release', owner, handle(async (req, res) => {
    const hub = hubs.get(String(req.params.paneId));
    if (hub?.lease.release(req.body?.lease)) {
      console.log(`takeover: released ${hub.paneId}`);
      hub.send({ type: 'writer', writer: hub.lease.writer(), reason: 'released' });
      res.json({ ok: true });
    } else {
      // Releasing what you no longer hold (it expired, or was forced) is not an error the app needs to show.
      res.json({ ok: true, held: false });
    }
  }));

  return Object.assign(r, { closeAll: () => { for (const h of [...hubs.values()]) h.close('server stopping'); hubs.clear(); } });
}
