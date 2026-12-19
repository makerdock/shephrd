/**
 * The box provider: the only place that knows how boxes are made. `instabox.ts` is the real one (the `instabox` CLI);
 * `FakeProvider` below backs the tests. Another provider would be one more implementation of this interface.
 */
import type { RelayProcess } from './channel.ts';

export type BoxState = 'creating' | 'running' | 'paused' | 'stopped' | 'gone' | 'unknown';

export interface Box {
  id: string;
  name: string;
  state: BoxState;
  /** Labels set at create; Shephrd's boxes carry `shephrd_session`. */
  meta: Record<string, string>;
  /** Epoch ms the box was created, when the provider says (the spend estimate's start). */
  createdAt?: number;
}

/** `create` was refused because a box with that name already exists (a retry after a lost reply, say). Never wraps another error. */
export class BoxNameConflictError extends Error {
  readonly boxName: string;
  constructor(boxName: string, detail: string) {
    super(`a box named ${boxName} already exists: ${detail}`);
    this.boxName = boxName;
  }
}

/** Whether a create failure's text says the name is taken (the instabox CLI reports it in its message, exit code varies). Only the name phrases count: a bare `409` or `conflict` is any other refusal (a quota, say) and must surface as itself. */
export const isNameConflict = (message: string): boolean => /already exists|already in use|name (is )?(taken|in use)|operation_conflict/i.test(message);

export interface CreateBoxOptions {
  name: string;
  /** A prepared snapshot to start from (preferred), else a template. */
  snapshot: string | null;
  template: string | null;
  vcpus: number;
  memMib: number;
  /** Plain, non-secret env only (`secrets.ts` `plainEnv`). */
  env: Record<string, string>;
  /** Provider Secret **names** to attach; the box sees placeholders, never values. */
  secrets: string[];
  meta: Record<string, string>;
  /** Idle minutes before the box pauses (memory and processes kept). */
  autoSuspendMin: number;
  /** Backstop: the provider deletes the box after this long regardless. */
  deleteAfterHours: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The transport cut stdout/stderr short (`instabox exec --json` says so); what is here is not the whole output. */
  truncated?: boolean;
}

export interface BoxProvider {
  readonly name: string;
  create(opts: CreateBoxOptions): Promise<Box>;
  /** Boxes whose meta matches every given pair. Must not wake paused boxes. */
  list(meta: Record<string, string>): Promise<Box[]>;
  /** Run a bash script in the box, given on stdin (never argv). Wakes a paused box. */
  exec(boxId: string, script: string, opts?: { timeoutMs?: number }): Promise<ExecResult>;
  remove(boxId: string): Promise<void>;
  /** Shut a box down (disks stay, processes don't). */
  stop(boxId: string): Promise<void>;
  /** Bring a paused or stopped box back. */
  resume(boxId: string): Promise<void>;
  /** USD spent today on the account, or null when unknown. */
  spentToday(): Promise<number | null>;
  /** Hold the box awake for `ttlSec` (an activity lease); renew before it lapses. */
  lease(boxId: string, task: string, ttlSec: number): Promise<void>;
  releaseLease(boxId: string, task: string): Promise<void>;
  /** argv for an interactive terminal on the box running `command` (the mirror pane). No secrets in it. */
  attachArgv(boxId: string, command: string[]): string[];
  /**
   * Start `command` in the box with piped stdio and no tty, and keep it running: the push channel (`channel.ts`). No
   * secrets in the command. Optional: without it the bridge only polls over `exec`.
   */
  openRelay?(boxId: string, command: string[]): RelayProcess;
  /**
   * Save an account Secret `name` = `value`, usable only on requests to `hosts` (the value goes to the provider on stdin,
   * never argv, and is not kept). Optional: a provider without it can't carry NoMac's key into boxes.
   */
  putSecret?(name: string, value: string, hosts: string[]): Promise<void>;
  /** Whether a proxy Secret `name` exists and may go to every one of `hosts` (read-only; works with an API key). */
  hasSecret?(name: string, hosts: string[]): Promise<boolean>;
}

/** An in-memory provider for tests: records every call, and runs scripted exec answers. */
export class FakeProvider implements BoxProvider {
  readonly name = 'fake';
  boxes = new Map<string, Box>();
  calls: { op: string; args: unknown[] }[] = [];
  leases = new Map<string, number>();
  spent: number | null = 0;
  private n = 0;
  /** Answer an exec: first handler whose `match` is in the script wins; default exit 0, empty output. */
  handlers: { match: string; reply: (boxId: string, script: string) => ExecResult | Promise<ExecResult> }[] = [];
  failCreate: Error | null = null;
  /** None unless a test gives one: the bridge then only polls. */
  openRelay?: BoxProvider['openRelay'];

  async create(opts: CreateBoxOptions): Promise<Box> {
    this.calls.push({ op: 'create', args: [opts] });
    if (this.failCreate) throw this.failCreate;
    // Like the real provider: a name is held by one box at a time.
    if ([...this.boxes.values()].some((b) => b.name === opts.name)) throw new BoxNameConflictError(opts.name, 'name already exists');
    const box: Box = { id: `box-${++this.n}`, name: opts.name, state: 'running', meta: { ...opts.meta } };
    this.boxes.set(box.id, box);
    return { ...box };
  }

  async list(meta: Record<string, string>): Promise<Box[]> {
    this.calls.push({ op: 'list', args: [meta] });
    return [...this.boxes.values()].filter((b) => Object.entries(meta).every(([k, v]) => b.meta[k] === v)).map((b) => ({ ...b }));
  }

  async exec(boxId: string, script: string): Promise<ExecResult> {
    this.calls.push({ op: 'exec', args: [boxId, script] });
    const box = this.boxes.get(boxId);
    if (!box) return { code: 1, stdout: '', stderr: `no box ${boxId}` };
    if (box.state === 'paused') box.state = 'running';
    const h = this.handlers.find((x) => script.includes(x.match));
    return h ? h.reply(boxId, script) : { code: 0, stdout: '', stderr: '' };
  }

  async remove(boxId: string): Promise<void> {
    this.calls.push({ op: 'remove', args: [boxId] });
    this.boxes.delete(boxId);
  }

  async stop(boxId: string): Promise<void> {
    this.calls.push({ op: 'stop', args: [boxId] });
    const b = this.boxes.get(boxId);
    if (b) b.state = 'stopped';
  }

  async resume(boxId: string): Promise<void> {
    this.calls.push({ op: 'resume', args: [boxId] });
    const b = this.boxes.get(boxId);
    if (b) b.state = 'running';
  }

  async spentToday(): Promise<number | null> {
    return this.spent;
  }

  async lease(boxId: string, task: string, ttlSec: number): Promise<void> {
    this.calls.push({ op: 'lease', args: [boxId, task, ttlSec] });
    this.leases.set(`${boxId}/${task}`, ttlSec);
  }

  async releaseLease(boxId: string, task: string): Promise<void> {
    this.calls.push({ op: 'release', args: [boxId, task] });
    this.leases.delete(`${boxId}/${task}`);
  }

  /** Secret values, kept apart from `calls` so a test can assert the value never reached an argv, env or script. */
  secretValues = new Map<string, string>();

  async putSecret(name: string, value: string, hosts: string[]): Promise<void> {
    this.calls.push({ op: 'putSecret', args: [name, hosts] });
    if (this.putSecretError) throw this.putSecretError;
    this.secretValues.set(name, value);
  }

  /** Set to make `putSecret` fail (an API key's exit 3). */
  putSecretError: Error | null = null;
  /** Secrets that already exist (saved in the dashboard): name → hosts. */
  existingSecrets = new Map<string, string[]>();

  async hasSecret(name: string, hosts: string[]): Promise<boolean> {
    this.calls.push({ op: 'hasSecret', args: [name, hosts] });
    const have = this.existingSecrets.get(name) ?? (this.secretValues.has(name) ? hosts : null);
    return !!have && hosts.every((h) => have.includes(h));
  }

  attachArgv(boxId: string, command: string[]): string[] {
    return ['fake-ssh', boxId, '--', ...command];
  }
}
