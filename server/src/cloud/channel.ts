/**
 * The push channel: one long-lived process per working box, so a call from the box reaches the bridge in milliseconds
 * instead of waiting for the next exec poll (~1.5 s of fixed cost each way). `bridge.ts` owns when a box has one and what
 * the bytes mean; this file owns the process, the frames and whether it is healthy.
 *
 * The provider runs `bash -s` in the box over ssh without a tty (`BoxProvider.openRelay`). `relayBootstrap()` goes down its
 * stdin, so argv holds nothing but options, and bash hands the rest of that stdin to the node relay it execs (bash reads
 * a pipe one byte at a time, so it never swallows a frame). The relay reads only `~/.shephrd/outbox.jsonl` and writes
 * only `~/.shephrd/inbox/`.
 *
 * Frames are one JSON object per line. Box → server lines start with `MARK` (a login banner is ignored before `hello`):
 *   hello {exists, size}        the relay is up; nothing is followed until a `seek`
 *   data  {from, size, b}       complete outbox lines from byte `from` (base64, ≤ `MAX_CHUNK_BYTES`)
 *   short {size}                the outbox is shorter than the offset asked for (truncated, or not the file we know)
 *   ok / no {id}                a reply file was / wasn't renamed into place
 *   pong  {n, size}             the answer to `ping`
 * Server → box:
 *   seek  {o}                   follow from byte `o`. It is also the ack: the relay sends at most one `data` or `short`
 *                               per `seek`, so neither side can queue more than that
 *   put   {id, b}               write one reply file (tmp + rename)
 *   ping  {n}                   every `pingMs`. A relay that hears nothing for 30 s exits, so none is left behind
 *
 * Everything from the box is untrusted: sizes are checked, a frame nobody asked for or a line over `MAX_FRAME_BYTES` ends
 * the channel, and the content goes through the same outbox parser as a poll. Whatever goes wrong here costs speed only:
 * the bridge falls back to exec.
 */
import type { Readable, Writable } from 'node:stream';
import { redact } from './secrets.ts';

/** The provider's half: a process in the box with piped stdio. `kill` reaches everything it started. */
export interface RelayProcess {
  pid?: number;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  onExit(fn: (why: string) => void): void;
  kill(signal: NodeJS.Signals): void;
}

/** What the box runs; everything else arrives on its stdin. */
export const RELAY_COMMAND = ['bash', '-s'];
const MARK = 'SHEPHRD_CH ';
/** The same window as one exec read (`outboxReadScript`). */
export const MAX_CHUNK_BYTES = 512 * 1024;
/** Longest line taken from a box: a full chunk in base64 plus its frame. */
export const MAX_FRAME_BYTES = 1024 * 1024;
/** A bigger reply goes by exec; so does any reply while this much is still waiting to leave. */
export const MAX_PUT_BYTES = 4 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * The relay itself. Plain CommonJS for whatever node the box has. It must not contain the agent's program name: the
 * bridge's liveness probe greps process command lines for it, and this text is one (`node -e`).
 */
export const RELAY_JS = `'use strict';
const fs = require('fs');
const base = require('os').homedir() + '/.shephrd', file = base + '/outbox.jsonl', inbox = base + '/inbox';
const MAX = ${MAX_CHUNK_BYTES}, MAX_IN = ${2 * MAX_PUT_BYTES};
const say = (o) => process.stdout.write('${MARK}' + JSON.stringify(o) + '\\n');
const bye = () => process.exit(0);
let pos = 0, armed = false, partial = -1, heard = Date.now();
const size = () => { try { return fs.statSync(file).size; } catch { return -1; } };
function pump() {
  if (!armed) return;
  const s = size();
  if (s < pos) { armed = false; return say({ t: 'short', size: Math.max(0, s) }); }
  if (s === pos || s === partial) return;
  let buf;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      buf = Buffer.alloc(Math.min(MAX, s - pos));
      buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, pos));
    } finally { fs.closeSync(fd); }
  } catch { return; }
  const end = buf.lastIndexOf(10) + 1;
  if (!end) { partial = s; return; }
  armed = false;
  say({ t: 'data', from: pos, size: s, b: buf.subarray(0, end).toString('base64') });
}
function put(id, b) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || typeof b !== 'string') return;
  const tmp = inbox + '/.' + id + '.' + process.pid + '.tmp';
  try {
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(tmp, Buffer.from(b, 'base64'));
    fs.renameSync(tmp, inbox + '/' + id + '.json');
    say({ t: 'ok', id });
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    say({ t: 'no', id });
  }
}
function onLine(line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'ping') say({ t: 'pong', n: m.n, size: Math.max(0, size()) });
  else if (m.t === 'put') put(m.id, m.b);
  else if (m.t === 'seek') { pos = m.o; armed = true; partial = -1; pump(); }
}
let parts = [], held = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  heard = Date.now();
  for (let nl; (nl = d.indexOf('\\n')) >= 0; d = d.slice(nl + 1)) {
    const line = parts.join('') + d.slice(0, nl);
    parts = []; held = 0;
    onLine(line);
  }
  if (d) { parts.push(d); held += d.length; }
  if (held > MAX_IN) bye();
});
process.stdin.on('end', bye).on('close', bye).on('error', bye);
process.stdout.on('error', bye);
let every = 100;
try { fs.watch(base, pump).on('error', () => {}); every = 500; } catch {}
setInterval(pump, every);
setInterval(() => { if (Date.now() - heard > 30000) bye(); }, 5000);
const s0 = size();
say({ t: 'hello', exists: s0 >= 0, size: Math.max(0, s0) });
`;

/** One line of bash: find node (an ssh command gets a bare PATH; the user's login shell knows better), then become the relay. */
export const relayBootstrap = () =>
  `command -v node >/dev/null 2>&1 || { n=$(bash -lc 'command -v node' </dev/null 2>/dev/null | tail -n 1); PATH="$PATH:/usr/local/bin\${n:+:\${n%/*}}"; }; exec node -e "$(printf %s '${Buffer.from(RELAY_JS).toString('base64')}' | base64 -d)" shephrd-relay\n`;

export interface ChannelTimings {
  pingMs: number;
  /** No pong for this long: not healthy, so the bridge polls again and sends replies by exec. */
  suspectMs: number;
  /** No pong for this long: the channel is ended. */
  deadMs: number;
  /** How long ssh and the relay have to say hello. */
  helloMs: number;
  /** How long a reply may wait for its ack (plus time for its size) before it goes by exec. */
  ackMs: number;
}
export const CHANNEL_TIMINGS: ChannelTimings = { pingMs: 2000, suspectMs: 5000, deadMs: 10_000, helloMs: 30_000, ackMs: 3000 };

export interface ChannelHandlers {
  /** The relay is up and sees the outbox at this size. Answer with `seek`, or `close` when it can't be the right file. */
  hello(size: number): void;
  data(from: number, size: number, chunk: Buffer): void;
  short(size: number): void;
  pong(size: number): void;
  /** Once, however it ended. `why` is null when the bridge closed it on purpose. */
  closed(why: string | null): void;
}

const count = (x: unknown): number | null => (typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null);

export class BoxChannel {
  private readonly proc: RelayProcess;
  private readonly on: ChannelHandlers;
  private readonly t: ChannelTimings;
  private up = false;
  private ended = false;
  private exited = false;
  private lastPong = 0;
  private lastBeat = 0;
  private pings = 0;
  /** The newest ping answered. */
  private ponged = 0;
  /** `seek`s sent and not yet answered: the number of `data` / `short` frames the box may still send. */
  private owed = 0;
  private parts: Buffer[] = [];
  private held = 0;
  private stderr = '';
  private readonly acks = new Map<string, (ok: boolean) => void>();
  private readonly beat: NodeJS.Timeout;
  private readonly hello: NodeJS.Timeout;

  constructor(proc: RelayProcess, on: ChannelHandlers, timings: Partial<ChannelTimings> = {}) {
    this.proc = proc;
    this.on = on;
    this.t = { ...CHANNEL_TIMINGS, ...timings };
    proc.onExit((why) => {
      this.exited = true;
      // The box's words: one plain line, whatever it wrote.
      const said = redact(this.stderr).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(-300);
      this.end(`the relay ended (${why})${said ? `: ${said}` : ''}`);
    });
    proc.stdin.on('error', () => this.end('its stdin closed'));
    proc.stdout.on('error', () => this.end('its stdout failed'));
    proc.stderr.on('error', () => {});
    proc.stderr.on('data', (d: Buffer) => (this.stderr = (this.stderr + d.toString()).slice(-2000)));
    proc.stdout.on('data', (d: Buffer) => this.feed(d));
    proc.stdin.write(relayBootstrap());
    this.hello = setTimeout(() => this.end('no hello in time'), this.t.helloMs);
    this.beat = setInterval(() => this.pulse(), this.t.pingMs);
    this.hello.unref?.();
    this.beat.unref?.();
  }

  /** Proven to work both ways within `suspectMs`. */
  healthy(): boolean {
    return this.up && !this.ended && Date.now() - this.lastPong < this.t.suspectMs;
  }

  /** Follow the outbox from this byte. Also tells the box it may send again. */
  seek(offset: number) {
    this.owed++;
    this.send({ t: 'seek', o: offset });
  }

  /** Write one reply file in the box. False: not confirmed, so send it another way (a second write of it is harmless). */
  put(id: string, json: string): Promise<boolean> {
    const bytes = Buffer.byteLength(json);
    if (!this.healthy() || !ID_RE.test(id) || this.acks.has(id) || bytes + this.proc.stdin.writableLength > MAX_PUT_BYTES) return Promise.resolve(false);
    return new Promise((resolve) => {
      const late = setTimeout(() => {
        this.acks.delete(id);
        resolve(false);
        this.end('a reply was never acknowledged');
      }, this.t.ackMs + bytes / 100);
      this.acks.set(id, (ok) => {
        clearTimeout(late);
        this.acks.delete(id);
        resolve(ok);
      });
      this.send({ t: 'put', id, b: Buffer.from(json).toString('base64') });
    });
  }

  /** End it on purpose (the box went idle, was untracked, or the server stops). */
  close() {
    this.end(null);
  }

  /** End it because it can't be trusted. */
  fail(why: string) {
    this.end(why);
  }

  private send(frame: Record<string, unknown>) {
    if (!this.ended) this.proc.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private pulse() {
    if (!this.up) return;
    const now = Date.now();
    // This process was stalled, not the box: a pong may be waiting unread, so give it one more beat.
    const stalled = now - this.lastBeat > this.t.pingMs * 2;
    this.lastBeat = now;
    if (!stalled && now - this.lastPong > this.t.deadMs) return this.end('no heartbeat');
    this.send({ t: 'ping', n: ++this.pings });
  }

  private feed(d: Buffer) {
    let from = 0;
    for (let nl: number; !this.ended && (nl = d.indexOf(10, from)) >= 0; from = nl + 1) {
      const line = Buffer.concat([...this.parts, d.subarray(from, nl)]);
      this.parts = [];
      this.held = 0;
      if (line.length > MAX_FRAME_BYTES) return this.end('a frame was too long');
      this.frame(line.toString());
    }
    if (this.ended) return;
    this.parts.push(d.subarray(from));
    this.held += d.length - from;
    if (this.held > MAX_FRAME_BYTES) this.end('a frame was too long');
  }

  private frame(line: string) {
    if (!line.startsWith(MARK)) return;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line.slice(MARK.length)) as Record<string, unknown>;
    } catch {
      return this.end('a frame was not JSON');
    }
    if (!m || typeof m !== 'object') return this.end('a frame was not an object');
    if (m.t === 'ok' || m.t === 'no') {
      if (typeof m.id === 'string') this.acks.get(m.id)?.(m.t === 'ok');
      return;
    }
    const size = count(m.size);
    if (size === null) return this.end('a frame had no size');
    if (m.t === 'hello' && !this.up) {
      if (m.exists !== true) return this.end('it sees no outbox');
      clearTimeout(this.hello);
      this.up = true;
      this.lastPong = this.lastBeat = Date.now();
      this.on.hello(size);
    } else if (!this.up) this.end('a frame came before hello');
    else if (m.t === 'pong') {
      const n = count(m.n);
      if (n === null || n <= this.ponged || n > this.pings) return; // an old answer proves nothing
      this.ponged = n;
      this.lastPong = Date.now();
      this.on.pong(size);
    } else if (m.t === 'data' || m.t === 'short') {
      if (this.owed-- <= 0) return this.end('a frame nobody asked for');
      if (m.t === 'short') return this.on.short(size);
      const start = count(m.from);
      const chunk = typeof m.b === 'string' ? Buffer.from(m.b, 'base64') : null;
      if (start === null || !chunk?.length || chunk.length > MAX_CHUNK_BYTES || chunk.at(-1) !== 10) return this.end('a bad data frame');
      this.on.data(start, size, chunk);
    }
  }

  private end(why: string | null) {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.hello);
    clearInterval(this.beat);
    this.parts = [];
    for (const settle of [...this.acks.values()]) settle(false);
    // EOF first: the relay exits on it, and ssh with it. The signals are for a connection that no longer carries EOF.
    this.proc.stdin.end();
    if (!this.exited) {
      const term = setTimeout(() => !this.exited && this.proc.kill('SIGTERM'), 500);
      const kill = setTimeout(() => !this.exited && this.proc.kill('SIGKILL'), 2500);
      term.unref?.();
      kill.unref?.();
    }
    this.on.closed(why);
  }
}
