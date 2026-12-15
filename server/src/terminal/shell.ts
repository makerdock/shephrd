import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import type { TerminalEvent, TerminalInfo } from '@shephrd/shared';
import { ownChild } from '../shutdown.ts';

/** Scrollback the server keeps per shell, for a reconnect. */
const KEEP_CHARS = 1_000_000;
/** One command that prints more than this is stopped: a runaway `yes` must not fill the machine's memory. */
export const OUTPUT_LIMIT = 16_000_000;
export const MAX_COMMAND = 32_000;
/** Output is sent in batches this far apart, so a fast stream is a few frames a second, not thousands. */
const FLUSH_MS = 40;
const MAX_FRAME = 64_000;
/** SIGINT did nothing for this long (a builtin loop): the shell is replaced. */
const KILL_AFTER_MS = 3000;

/** CSI, OSC and other escape sequences, plus control characters other than \n and \t. */
const ESCAPES = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Terminal text for the app: no escapes or control bytes; a carriage return (a progress bar) is a new line. */
export function clean(text: string): string {
  return text.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(CONTROL, '�');
}

export class TerminalError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * One persistent bash on the server machine. Commands are written to its stdin as an `eval` of a base64 blob (so any text,
 * including quotes and newlines, is one command; `cd` and exports persist), with stdin of the command itself on /dev/null
 * (a command that reads input ends instead of hanging). A marker line after each command carries its exit code and `$PWD`.
 * No PTY: output is a pipe, so full-screen programs (vim, top) do not work; this is a command runner.
 */
export class Shell extends EventEmitter<{ event: [TerminalEvent] }> {
  readonly id = randomBytes(6).toString('hex');
  readonly createdAt = Date.now();
  readonly shell = '/bin/bash';
  cwd: string;
  running = false;
  exit: number | null = null;
  seq = 0;
  closed = false;
  lastUsed = Date.now();
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly mark = `\u001fSHEPHRD-${randomBytes(8).toString('hex')}:`;
  private pending = '';
  private decoder = new TextDecoder('utf-8');
  private chunks: { seq: number; text: string }[] = [];
  private kept = 0;
  private batch = '';
  private timer: NodeJS.Timeout | null = null;
  private produced = 0;
  private command = '';
  private killTimer: NodeJS.Timeout | null = null;

  readonly workspaceId: string | null;

  constructor(cwd: string, workspaceId: string | null = null) {
    super();
    this.cwd = cwd;
    this.workspaceId = workspaceId;
    this.start();
  }

  info(): TerminalInfo {
    return { id: this.id, cwd: this.cwd, shell: this.shell, home: os.homedir(), running: this.running, exit: this.exit, createdAt: this.createdAt, seq: this.seq, workspaceId: this.workspaceId };
  }

  /** Output after `since`, and whether some of it already fell off the scrollback. */
  replay(since: number): { chunks: { seq: number; text: string }[]; truncated: boolean } {
    this.flush();
    const first = this.chunks[0];
    const truncated = first != null && since < first.seq - 1;
    return { chunks: this.chunks.filter((c) => c.seq > since), truncated };
  }

  private start() {
    const child = ownChild(spawn(this.shell, ['--noprofile', '--norc'], {
      cwd: this.cwd,
      env: { ...process.env, TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', NO_COLOR: '1', PS1: '' },
      stdio: ['pipe', 'pipe', 'pipe'],
    }));
    this.child = child;
    this.decoder = new TextDecoder('utf-8');
    this.pending = '';
    const onData = (buf: Buffer) => {
      if (this.child !== child) return;
      this.pending += this.decoder.decode(buf, { stream: true });
      this.drain();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => {});
    child.on('error', (err) => {
      if (this.child === child) this.close(`could not start ${this.shell}: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.close(`shell exited (${signal ?? `code ${code}`})`);
    });
    // stderr joins stdout in the shell itself, so the two stay in order. `trap :` keeps the shell alive when Ctrl-C kills the command it waits for.
    child.stdin.write('exec 2>&1\ntrap : INT\n');
  }

  /** Run one command in the shell. */
  run(command: string) {
    if (this.closed || !this.child) throw new TerminalError(410, 'this terminal is closed');
    if (this.running) throw new TerminalError(409, 'a command is still running; stop it first (Ctrl-C)');
    if (!command.trim()) throw new TerminalError(400, 'empty command');
    if (command.length > MAX_COMMAND) throw new TerminalError(413, `command too long (over ${MAX_COMMAND} characters)`);
    this.running = true;
    this.command = command;
    this.produced = 0;
    this.lastUsed = Date.now();
    const b64 = Buffer.from(command, 'utf8').toString('base64');
    const mark = this.mark.replace('\u001f', '\\037');
    this.child.stdin.write(`eval "$(printf %s ${b64} | base64 -d)" </dev/null\n__rc=$?\nprintf '${mark}%s\\t%s\\n' "$__rc" "$PWD"\n`);
    this.emitState();
  }

  /** Ctrl-C: SIGINT to everything the shell started; the shell itself is replaced if that did nothing. */
  interrupt() {
    if (!this.running || !this.child?.pid) return;
    const pid = this.child.pid;
    const child = this.child;
    descendants(pid, (pids) => {
      for (const p of pids.reverse()) {
        try {
          process.kill(p, 'SIGINT');
        } catch {}
      }
    });
    if (this.killTimer) clearTimeout(this.killTimer);
    this.killTimer = setTimeout(() => {
      this.killTimer = null;
      if (this.running && this.child === child) this.replaceShell('did not stop; the shell was restarted');
    }, KILL_AFTER_MS);
  }

  /** Kill the shell and start a fresh one in the last known folder. */
  private replaceShell(why: string) {
    const old = this.child;
    this.child = null;
    if (old?.pid) {
      descendants(old.pid, (pids) => {
        for (const p of [...pids.reverse(), old.pid!]) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {}
        }
      });
    }
    this.pending = '';
    this.running = false;
    this.exit = 130;
    this.push(`\n[${why}]\n`);
    if (!fs.existsSync(this.cwd)) this.cwd = os.homedir();
    this.start();
    this.emitState();
  }

  close(reason: string) {
    if (this.closed) return;
    this.closed = true;
    if (this.killTimer) clearTimeout(this.killTimer);
    const old = this.child;
    this.child = null;
    if (old?.pid) {
      descendants(old.pid, (pids) => {
        for (const p of [...pids.reverse(), old.pid!]) {
          try {
            process.kill(p, 'SIGKILL');
          } catch {}
        }
      });
    }
    this.running = false;
    this.flush();
    this.emit('event', { type: 'closed', reason });
  }

  /** Split what the shell printed into output and the end-of-command marker. */
  private drain() {
    for (;;) {
      const at = this.pending.indexOf(this.mark);
      if (at < 0) {
        // Hold back a tail that could be the start of the marker.
        let cut = this.pending.length;
        for (let k = Math.min(this.pending.length, this.mark.length - 1); k > 0; k--) {
          if (this.pending.endsWith(this.mark.slice(0, k))) {
            cut = this.pending.length - k;
            break;
          }
        }
        this.output(this.pending.slice(0, cut));
        this.pending = this.pending.slice(cut);
        return;
      }
      const end = this.pending.indexOf('\n', at);
      if (end < 0) {
        this.output(this.pending.slice(0, at));
        this.pending = this.pending.slice(at);
        return;
      }
      this.output(this.pending.slice(0, at));
      const [code, dir] = this.pending.slice(at + this.mark.length, end).split('\t');
      this.pending = this.pending.slice(end + 1);
      this.flush();
      this.running = false;
      this.exit = Number(code) || 0;
      if (dir) this.cwd = dir;
      if (this.killTimer) clearTimeout(this.killTimer);
      this.killTimer = null;
      this.emitState();
    }
  }

  private output(raw: string) {
    if (!raw) return;
    this.produced += raw.length;
    if (this.produced > OUTPUT_LIMIT) {
      if (this.produced - raw.length <= OUTPUT_LIMIT) {
        this.push(`\n[output limit reached (${OUTPUT_LIMIT / 1_000_000} MB): stopping the command]\n`);
        this.interrupt();
      }
      return;
    }
    this.push(raw);
  }

  private push(raw: string) {
    this.batch += clean(raw);
    if (this.batch.length >= MAX_FRAME) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  private flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    while (this.batch) {
      const text = this.batch.slice(0, MAX_FRAME);
      this.batch = this.batch.slice(MAX_FRAME);
      const chunk = { seq: ++this.seq, text };
      this.chunks.push(chunk);
      this.kept += text.length;
      while (this.kept > KEEP_CHARS && this.chunks.length > 1) this.kept -= this.chunks.shift()!.text.length;
      this.emit('event', { type: 'output', ...chunk });
    }
  }

  private emitState() {
    this.flush();
    this.emit('event', { type: 'state', running: this.running, cwd: this.cwd, exit: this.exit, command: this.running ? this.command : undefined });
  }
}

/** Every process under `pid` (children first is up to the caller: the list is parents before children). */
function descendants(pid: number, done: (pids: number[]) => void) {
  execFile('ps', ['-A', '-o', 'pid=,ppid='], { maxBuffer: 4_000_000 }, (err, out) => {
    if (err) return done([]);
    const kids = new Map<number, number[]>();
    for (const line of out.split('\n')) {
      const [p, pp] = line.trim().split(/\s+/).map(Number);
      if (p && pp != null) kids.set(pp, [...(kids.get(pp) ?? []), p]);
    }
    const found: number[] = [];
    const queue = [pid];
    while (queue.length) for (const k of kids.get(queue.shift()!) ?? []) (found.push(k), queue.push(k));
    done(found);
  });
}
