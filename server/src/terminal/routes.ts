import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TerminalEvent } from '@shephrd/shared';
import { Shell, TerminalError } from './shell.ts';

const MAX_TERMINALS = 4;
/** A shell nobody is watching and nothing is running in goes after this. */
const IDLE_MS = 60 * 60 * 1000;

/**
 * `/api/terminals`: shells on the machine the server runs on (docs/API.md "Terminal"). It has no auth of its own and
 * must not: it is mounted inside `apiRouter`, so it sits behind exactly what every other route does (the localhost guard
 * on the app's listener; on the LAN listener a paired device's token, and only a full-scope device: it is not on
 * `LAN_ALLOWLIST`, so a phone gets 404). A shell can do whatever the server's user can.
 */
export function terminalRouter() {
  const r = express.Router();
  const shells = new Map<string, Shell>();

  const reap = setInterval(() => {
    for (const s of shells.values()) if (!s.running && s.listeners('event').length === 0 && Date.now() - s.lastUsed > IDLE_MS) s.close('closed: idle for an hour');
  }, 5 * 60 * 1000);
  reap.unref();

  function find(id: string): Shell {
    const s = shells.get(id);
    if (!s || s.closed) throw new TerminalError(404, 'no such terminal (it was closed): open a new one');
    return s;
  }
  const guarded = (fn: (req: express.Request, res: express.Response) => void): express.RequestHandler => (req, res) => {
    try {
      fn(req, res);
    } catch (err) {
      if (err instanceof TerminalError) return void res.status(err.status).json({ error: err.message });
      res.status(500).json({ error: (err as Error).message });
    }
  };

  r.get('/terminals', (_req, res) => {
    res.json([...shells.values()].filter((s) => !s.closed).map((s) => s.info()));
  });

  r.post('/terminals', guarded((req, res) => {
    const want = typeof req.body?.cwd === 'string' && req.body.cwd ? req.body.cwd : os.homedir();
    const cwd = want.startsWith('~') ? path.join(os.homedir(), want.slice(1)) : want;
    if (!path.isAbsolute(cwd) || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new TerminalError(400, `not a folder on this machine: ${want}`);
    for (const [id, s] of shells) if (s.closed) shells.delete(id);
    if (shells.size >= MAX_TERMINALS) {
      const idle = [...shells.values()].filter((s) => !s.running).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) throw new TerminalError(429, `${MAX_TERMINALS} terminals are already running commands`);
      idle.close('closed: replaced by a new terminal');
      shells.delete(idle.id);
    }
    const s = new Shell(cwd);
    shells.set(s.id, s);
    res.status(201).json(s.info());
  }));

  r.get('/terminals/:id/stream', (req, res) => {
    let s: Shell;
    try {
      s = find(String(req.params.id));
    } catch (err) {
      return void res.status((err as TerminalError).status).json({ error: (err as Error).message });
    }
    const since = Number(req.query.since) || 0;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    // Raw frames, not `sseFrame`: this is the owner's own shell, and redacting its output would hide what they asked to see.
    const send = (ev: TerminalEvent) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
    const { chunks, truncated } = s.replay(since);
    send({ type: 'hello', info: s.info(), truncated });
    for (const c of chunks) send({ type: 'output', ...c });
    const live = (ev: TerminalEvent) => {
      send(ev);
      if (ev.type === 'closed') res.end();
    };
    s.on('event', live);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      s.off('event', live);
      s.lastUsed = Date.now();
    });
  });

  r.post('/terminals/:id/run', guarded((req, res) => {
    const command = req.body?.command;
    if (typeof command !== 'string') throw new TerminalError(400, 'command must be a string');
    find(String(req.params.id)).run(command);
    res.status(202).json({ ok: true });
  }));

  r.post('/terminals/:id/interrupt', guarded((req, res) => {
    find(String(req.params.id)).interrupt();
    res.json({ ok: true });
  }));

  r.delete('/terminals/:id', guarded((req, res) => {
    const s = shells.get(String(req.params.id));
    if (!s) throw new TerminalError(404, 'no such terminal');
    s.close('closed');
    shells.delete(s.id);
    res.json({ ok: true });
  }));

  return Object.assign(r, { closeAll: () => { for (const s of shells.values()) s.close('server stopping'); shells.clear(); clearInterval(reap); } });
}

