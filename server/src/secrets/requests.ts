import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { isUtf8 } from 'node:buffer';
import type { AttentionItem, Orchestrator, SecretAnswer, SecretRequest, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import { nomacSecretRefusal } from './nomac-guard.ts';
import { SERVER_SAVED_NOTE, saveServerSecret, savesAtServer } from './server-store.ts';
import { BOX_ENV_PATH } from '../cloud/envwrite.ts';
import { addLiteralSecret, redact } from '../redact.ts';
import { SecretError, checkGitSafe, checkName, checkValue, formatFileText, hasKey, realRoots, resolveTarget, upsertEnv } from './envfile.ts';
import { recordSaved } from './registry.ts';

/**
 * `request_secret`: an agent asks the user for an API key or other secret, the user pastes it on a Needs-you card (Mac
 * or iPhone), and Shephrd writes `NAME=value` into an env file. The agent only ever hears `{saved: true, name, path}` or
 * `{cancelled: true}`; the value goes from the answer route's body straight into the file and nowhere else:
 *
 * - It is never kept on the request (only `name`, `why` and `target` are), so it can't reach a card, an SSE `state` or
 *   `attention` event, a push, the database, the ledger, memory or the recall index.
 * - It is registered with `redact.ts` (`addLiteralSecret`) before the file is written, so if it ever shows up in text
 *   afterwards (the agent `cat`s the file) it is redacted like any typed token.
 * - Errors name the file, never the value; nothing here logs.
 *
 * A request has no time limit: its card stays in Needs-you until the user saves or cancels it. The caller (the plugin's MCP
 * tool, the headless Workspace agent's tool, a cloud box's call handler) `open`s one and `wait`s on it in short polls for
 * up to `INLINE_MS`, so a quick answer comes back inline; then it `detach`es and gets `{pending: true, id}`. A caller not
 * heard from for `STALE_MS` is detached the same way. When the user answers a detached request, `notify` tells the
 * requester (`secrets/notify.ts`: a `[report]` to the Workspace agent, or a message typed into the Session's pane, local
 * or a cloud mirror) with `{saved, name, path}` or `{cancelled, name}`, never the value.
 *
 * Open requests survive a server restart: their metadata (id, name, why, target, who, createdAt, a box id; never a value,
 * there is none on a request) is written to `<dataDir>/secret-requests.json` on every change and reloaded by the next
 * `SecretRequests` as detached requests, so the user can answer them and the requester is told.
 *
 * From a cloud Session (#188) the caller is the box's mirror pane (`cloud/calls.ts` drives open → poll → close on
 * loopback). Such a request's target is always the box's `~/.config/shephrd/env` (`BOX_ENV_PATH`), nothing is written
 * on this Mac: a `BoxWriter` (the call handler's `attachBoxWriter`, else `boxWriterFor(boxId)` after a restart or once the
 * handler has returned) sends the value into the box over exec stdin (`cloud/envwrite.ts`), and `answer` hands the value
 * to it instead of `upsertEnv`. No writer → 409, never a fallback to a local file.
 */

export type SecretOutcome = { saved: true; name: string; path: string; serverSaved?: true; note?: string } | { cancelled: true; name: string; reason?: string };

/** The largest file a card takes. */
export const MAX_FILE_BYTES = 1024 * 1024;
/** Where uploaded secret files go (0700; each file 0600). Never under a git work tree: it is Shephrd's data dir. */
export const secretFilesDir = () => path.join(config.dataDir, 'secrets');
/** An extension in an `accept` list: `.p8`, lower case. */
const EXT_RE = /^\.[a-z0-9]{1,10}$/;

/** `accept` as given (`['.p8', 'PEM']`) → `['.p8', '.pem']`. */
export function checkAccept(accept: unknown): string[] {
  if (accept == null) return [];
  if (!Array.isArray(accept) || accept.length > 12) throw new SecretError(400, 'accept must be a short list of file extensions like [".p8"]');
  const out = accept.map((a) => {
    const e = typeof a === 'string' ? (a.startsWith('.') ? a : `.${a}`).toLowerCase() : '';
    if (!EXT_RE.test(e)) throw new SecretError(400, `accept: "${String(a)}" is not a file extension like .p8`);
    return e;
  });
  return [...new Set(out)];
}

export const POLL_MS = 20_000;
export const STALE_MS = 60_000;
/** How long a caller waits for a quick answer before it gets `{pending: true, id}` and the user answers whenever. */
export const INLINE_MS = 60_000;

const run = promisify(execFile);

/** Writes a saved value into a cloud box (`cloud/envwrite.ts` `writeBoxEnv`, bound to the box). Throws without the value. */
export type BoxWriter = (name: string, value: string) => Promise<void>;

type Entry = {
  req: SecretRequest;
  lastPoll: number;
  outcome: SecretOutcome | null;
  /** An answer is being written: a second Save gets 409. */
  busy: boolean;
  waiters: Set<(o: SecretOutcome | 'pending' | 'gone') => void>;
  /** A cloud Session's request: the box id, and the writer its call handler attached. */
  box?: { id: string; writer: BoxWriter | null };
  /** Nobody is waiting on it: whoever answers it later, the requester is told (`notify`). */
  detached: boolean;
};

/** Where open requests are kept across restarts. */
export const requestsFile = () => path.join(config.dataDir, 'secret-requests.json');

/** Who's asking, as the request needs it. */
export interface SecretCaller {
  workspace: Workspace;
  /** null for the headless Workspace agent. */
  orchestrator: Orchestrator | null;
  paneId: string | null;
  level: 'workspace' | 'project' | 'worker';
}

/** The paths a secret may go into: Shephrd's data dir, every Workspace's checkout and every Session's worktree. */
export function allowedRoots(workspaces: Workspace[]): string[] {
  const roots: (string | null)[] = [config.dataDir];
  for (const ws of workspaces) {
    roots.push(ws.root);
    for (const o of ws.orchestrators) if (o.session && !o.session.cloud) roots.push(o.session.path);
  }
  return realRoots(roots);
}

/** Where a caller's relative target (and the default `.env`) resolves: its worktree, else its checkout; the data dir for the Workspace agent. */
export async function baseDir(c: SecretCaller): Promise<string> {
  if (c.level === 'workspace' || !c.orchestrator) return config.dataDir;
  const o = c.orchestrator;
  if (o.session?.cloud) throw new SecretError(400, 'request_secret is not available in a cloud Session');
  if (o.session?.path) return o.session.path;
  const cwd = o.agents.find((a) => a.paneId === c.paneId)?.cwd ?? o.agents[0]?.cwd ?? null;
  if (cwd) {
    try {
      const { stdout } = await run('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 5000 });
      if (stdout.trim()) return stdout.trim();
    } catch {
      // not a repo
    }
    return cwd;
  }
  if (c.workspace.root) return c.workspace.root;
  throw new SecretError(400, 'no working folder to put the env file in: pass an absolute target');
}

function whoOf(c: SecretCaller): string {
  if (c.level === 'workspace' || !c.orchestrator) return 'Workspace agent';
  return c.level === 'worker' ? `A Worker of ${c.orchestrator.name}` : c.orchestrator.name;
}

/**
 * A request as its Needs-you card (`vault:<id>`, kind `blocked`). Carries no value: there is none to carry. Not
 * `secret:<id>`: render-side redaction reads `secret:<uuid>` as a credential and would blank the id.
 */
/** Longest `howTo` kept (characters). */
export const HOW_TO_MAX = 2000;

export const HOW_TO_REQUIRED =
  'howTo is required: short markdown with numbered steps to create or find the secret, each link written as [text](https://…) (a prefilled link where the service has one, e.g. https://github.com/settings/tokens/new?scopes=repo&description=Shephrd), naming the exact permission or scope, the resource and the expiry to pick. Call request_secret again with howTo.';

export function secretCard(r: SecretRequest): AttentionItem {
  return {
    id: `vault:${r.id}`,
    workspaceId: r.workspaceId,
    kind: 'blocked',
    title: `${r.who} needs ${r.name}`,
    summary:
      r.kind === 'file'
        ? `${r.why} Upload a file${r.accept.length ? ` (${r.accept.join(', ')})` : ''}; saved to ${r.target}${r.envTarget ? ` and into ${r.name} in ${r.envTarget}` : ''}.`
        : `${r.why} Saved to ${r.target}${r.target === BOX_ENV_PATH ? ' in its cloud box' : ''}.`,
    at: r.createdAt,
    orchestratorId: r.orchestratorId,
    paneId: r.paneId,
    requestId: null,
    pr: null,
    options: [],
    actions: [],
    secret: r,
  };
}

export class SecretRequests {
  private entries = new Map<string, Entry>();
  private readonly now: () => number;
  /** Called whenever the set of open requests changes (the fleet rebuilds Needs-you). */
  onChange: () => void = () => {};
  /** Tells the requester of a detached request how it ended (`secrets/notify.ts`; wired in http/routes.ts). Never gets a value. */
  notify: (req: SecretRequest, out: SecretOutcome) => void = () => {};
  /** A box's writer when its call handler is gone (after a restart, or once it returned `pending`); wired in http/routes.ts. */
  boxWriterFor: (boxId: string) => BoxWriter | null = () => null;

  private readonly file: string | null;

  /** `file`: where open requests persist (null: nowhere). Any still-open request in it comes back as a card. */
  constructor(now: () => number = Date.now, file: string | null = requestsFile()) {
    this.now = now;
    this.file = file;
    this.restore();
    setInterval(() => this.sweep(), POLL_MS).unref();
  }

  private restore() {
    if (!this.file) return;
    let list: unknown;
    try {
      list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return;
    }
    if (!Array.isArray(list)) return;
    const t = this.now();
    for (const rec of list as { req?: Partial<SecretRequest>; box?: unknown }[]) {
      const r = rec?.req;
      // Only the known metadata fields come back, so nothing else in the file can reach a card.
      if (!r || typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.target !== 'string') continue;
      let name: string;
      try {
        name = checkName(r.name);
      } catch {
        continue;
      }
      const req: SecretRequest = {
        id: r.id,
        name,
        why: typeof r.why === 'string' ? r.why.slice(0, 500) : '',
        howTo: typeof r.howTo === 'string' ? r.howTo.slice(0, HOW_TO_MAX) : '',
        target: r.target,
        replaces: r.replaces === true,
        who: typeof r.who === 'string' ? r.who : 'An agent',
        paneId: typeof r.paneId === 'string' ? r.paneId : null,
        orchestratorId: typeof r.orchestratorId === 'string' ? r.orchestratorId : null,
        workspaceId: typeof r.workspaceId === 'string' ? r.workspaceId : '',
        createdAt: typeof r.createdAt === 'number' ? r.createdAt : t,
        kind: r.kind === 'file' ? 'file' : 'text',
        accept: Array.isArray(r.accept) ? r.accept.filter((a): a is string => typeof a === 'string' && EXT_RE.test(a)) : [],
        maxBytes: MAX_FILE_BYTES,
        envTarget: r.kind === 'file' && typeof r.envTarget === 'string' ? r.envTarget : null,
      };
      const box = typeof rec.box === 'string' && rec.box ? { id: rec.box, writer: null } : undefined;
      this.entries.set(req.id, { req, lastPoll: t, outcome: null, busy: false, waiters: new Set(), detached: true, ...(box ? { box } : {}) });
    }
  }

  /** The open requests (no outcome, not a box's) go to disk. Best effort: a failed write never fails a request. */
  private persist() {
    if (!this.file) return;
    const open = [...this.entries.values()].filter((e) => !e.outcome).map((e) => ({ req: e.req, ...(e.box ? { box: e.box.id } : {}) }));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(open), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch {
      // nothing to say that is safe and useful
    }
  }

  /** A new request, checked: a bad name or target is refused here, before any card shows. */
  async open(c: SecretCaller, input: { name?: unknown; why?: unknown; howTo?: unknown; target?: unknown; kind?: unknown; accept?: unknown }, roots: string[]): Promise<SecretRequest> {
    const name = checkName(input.name);
    const refused = nomacSecretRefusal(name);
    if (refused) throw new SecretError(400, refused);
    const why = typeof input.why === 'string' && input.why.trim() ? input.why.trim().slice(0, 500) : null;
    if (!why) throw new SecretError(400, 'why is required: one line on what the secret is for');
    const howTo = typeof input.howTo === 'string' && input.howTo.trim() ? input.howTo.trim().slice(0, HOW_TO_MAX) : null;
    if (!howTo) throw new SecretError(400, HOW_TO_REQUIRED);
    const cloudBox = c.level !== 'workspace' && c.orchestrator?.session?.cloud?.box ? c.orchestrator.session.cloud.box : null;
    if (cloudBox && input.target != null && input.target !== BOX_ENV_PATH) {
      throw new SecretError(400, `in a cloud Session a secret always goes into ${BOX_ENV_PATH} in the box: leave target out`);
    }
    if (input.kind != null && input.kind !== 'text' && input.kind !== 'file') throw new SecretError(400, "kind must be 'text' or 'file'");
    const accept = checkAccept(input.accept);
    const kind: 'text' | 'file' = input.kind === 'file' || accept.length ? 'file' : 'text';
    if (kind === 'file' && cloudBox) throw new SecretError(400, 'a file secret is not available in a cloud Session yet: ask for the value as text, or ask the Workspace agent');
    let target: string;
    let envTarget: string | null = null;
    if (kind === 'file') {
      // The file always goes into the data dir; `target` (optional) names an env file that also gets its text.
      if (input.target != null) {
        envTarget = resolveTarget(input.target, await baseDir(c), roots);
        await checkGitSafe(envTarget);
      }
      target = path.join(secretFilesDir(), name) + (accept.length === 1 ? accept[0] : '');
    } else {
      target = cloudBox ? BOX_ENV_PATH : resolveTarget(input.target, await baseDir(c), roots);
      if (!cloudBox) await checkGitSafe(target);
    }
    // One open request per key and file: asking again replaces the old card.
    for (const [id, e] of this.entries) if (!e.outcome && e.req.name === name && e.req.target === target) this.finish(id, e, { cancelled: true, name, reason: 'asked again' }, true);
    const now = this.now();
    const req: SecretRequest = {
      id: randomUUID(),
      name,
      why,
      howTo,
      target,
      // The box's file isn't readable from here without an exec; the card just doesn't say "replaces".
      replaces: cloudBox ? false : kind === 'file' ? fs.existsSync(target) : hasKey(target, name),
      who: whoOf(c),
      paneId: c.level === 'workspace' && !c.orchestrator ? null : c.paneId,
      orchestratorId: c.orchestrator?.id ?? null,
      workspaceId: c.workspace.id,
      createdAt: now,
      kind,
      accept,
      maxBytes: MAX_FILE_BYTES,
      envTarget,
    };
    const entry: Entry = { req, lastPoll: now, outcome: null, busy: false, waiters: new Set(), detached: false, ...(cloudBox ? { box: { id: cloudBox, writer: null } } : {}) };
    this.entries.set(req.id, entry);
    this.changed();
    return req;
  }

  /**
   * A cloud call handler binds the writer for its own request: only when the request is open and was opened by a pane
   * of that same box. False otherwise (the handler then closes it).
   */
  attachBoxWriter(id: string, boxId: string, writer: BoxWriter): boolean {
    const e = this.entries.get(id);
    if (!e || e.outcome || !e.box || e.box.id !== boxId) return false;
    e.box.writer = writer;
    return true;
  }

  /** The caller waits: the outcome at once when there is one, else `pending` after `ms`; `gone` for an unknown id. */
  wait(id: string, ms = POLL_MS): Promise<SecretOutcome | 'pending' | 'gone'> {
    const e = this.entries.get(id);
    if (!e) return Promise.resolve('gone');
    e.lastPoll = this.now();
    e.detached = false;
    if (e.outcome) return Promise.resolve(this.take(id, e));
    return new Promise((done) => {
      const timer = setTimeout(() => {
        e.waiters.delete(finish);
        e.lastPoll = this.now();
        done('pending');
      }, ms);
      timer.unref?.();
      const finish = (o: SecretOutcome | 'pending' | 'gone') => {
        clearTimeout(timer);
        done(o);
      };
      e.waiters.add(finish);
    });
  }

  /**
   * The caller stops waiting for now: the outcome when the user already answered, else `pending` and the request stays
   * open, its card in Needs-you, and whoever answers it later, the requester is told (`notify`).
   */
  detach(id: string): SecretOutcome | 'pending' | 'gone' {
    const e = this.entries.get(id);
    if (!e) return 'gone';
    if (e.outcome) return this.take(id, e);
    e.detached = true;
    for (const w of e.waiters) w('pending');
    e.waiters.clear();
    return 'pending';
  }

  /**
   * The user saved or cancelled on the card. A value is checked, registered for redaction, and written; the request then
   * resolves for its waiting agent. Throws `SecretError` 409 when it is no longer open, 400 for a bad value, 403 when the
   * target stopped being a safe place (it became a symlink, it is tracked now).
   */
  async answer(id: string, a: SecretAnswer): Promise<SecretOutcome> {
    const e = this.live(id);
    if (!e || e.outcome) throw new SecretError(409, 'This request is no longer open: it was already answered or cancelled.');
    if (e.busy) throw new SecretError(409, 'This request is already being saved.');
    const { name, target } = e.req;
    if (a?.cancel === true) {
      const out: SecretOutcome = { cancelled: true, name };
      this.finish(id, e, out);
      return out;
    }
    if (e.req.kind === 'file') throw new SecretError(400, 'This request wants a file: upload it, or cancel.');
    const value = checkValue(a?.value);
    if (e.box) return this.answerBox(id, e, value);
    e.busy = true;
    let real = target;
    try {
      addLiteralSecret(value);
      // Checked again at write time: the folder or the file may have changed since the card showed.
      real = resolveTarget(target, path.dirname(target), [path.dirname(target)]);
      await checkGitSafe(real);
      upsertEnv(real, name, value);
    } catch (err) {
      e.busy = false;
      if (err instanceof SecretError) throw err;
      // An fs error message names the path, never the value.
      throw new SecretError(500, `Could not write ${target}: ${(err as NodeJS.ErrnoException).code ?? 'write failed'}`);
    }
    // Listed in Settings → Keys & secrets from now on (the registry's index: name and path, never the value).
    try {
      recordSaved(name, real);
    } catch (err) {
      console.error('[secrets] could not index the saved key:', (err as NodeJS.ErrnoException).code ?? 'failed');
    }
    const out: SecretOutcome = { saved: true, name, path: target };
    this.finish(id, e, out);
    return out;
  }

  /**
   * The user uploaded a file on a `file` card. Checked (open, type, size, not empty), registered for redaction when it
   * is text, written 0600 to `<dataDir>/secrets/<NAME><ext>` through a temp file, and, when the request named an env
   * file, its text goes under `NAME` there too. The agent hears `{saved, name, path}` only; nothing here logs a byte.
   */
  async answerFile(id: string, filename: string, bytes: Buffer): Promise<SecretOutcome> {
    const e = this.live(id);
    if (!e || e.outcome) throw new SecretError(409, 'This request is no longer open: it was already answered or cancelled.');
    if (e.req.kind !== 'file') throw new SecretError(400, 'This request wants a pasted value, not a file.');
    if (e.busy) throw new SecretError(409, 'This request is already being saved.');
    const { name, accept, envTarget } = e.req;
    if (bytes.length === 0) throw new SecretError(400, 'the file is empty');
    if (bytes.length > e.req.maxBytes) throw new SecretError(413, `the file is larger than ${Math.round(e.req.maxBytes / 1024)} KB`);
    const ext = path.extname(path.basename(filename)).toLowerCase();
    if (accept.length && !accept.includes(ext)) throw new SecretError(400, `this card takes ${accept.join(' or ')} files, not ${ext || 'a file without an extension'}`);
    const dest = path.join(secretFilesDir(), name) + (accept.length ? ext : '');
    const text = isUtf8(bytes) ? bytes.toString('utf8') : null;
    e.busy = true;
    try {
      if (envTarget && text === null) throw new SecretError(400, 'the file is not text, so it cannot go into an env var');
      const line = envTarget && text !== null ? formatFileText(text) : null;
      if (text !== null) {
        addLiteralSecret(text.trim());
        for (const l of text.split(/\r?\n/)) addLiteralSecret(l.trim());
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const st = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (st && !st.isFile()) throw new SecretError(403, `${dest} is not a regular file: refusing to write a secret through it`);
      const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${randomUUID().slice(0, 8)}.tmp`);
      try {
        fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, dest);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      fs.chmodSync(dest, 0o600);
      if (envTarget && line) {
        const real = resolveTarget(envTarget, path.dirname(envTarget), [path.dirname(envTarget)]);
        await checkGitSafe(real);
        upsertEnv(real, name, '', () => line);
      }
    } catch (err) {
      e.busy = false;
      if (err instanceof SecretError) throw err;
      throw new SecretError(500, `Could not write ${dest}: ${(err as NodeJS.ErrnoException).code ?? 'write failed'}`);
    }
    const out: SecretOutcome = { saved: true, name, path: dest };
    this.finish(id, e, out);
    return out;
  }

  /** Save into a cloud box: through the attached writer only; nothing touches a file on this Mac. */
  private async answerBox(id: string, e: Entry, value: string): Promise<SecretOutcome> {
    const { name, target } = e.req;
    const writer = e.box?.writer ?? (e.box ? this.boxWriterFor(e.box.id) : null);
    if (!writer) throw new SecretError(409, 'The cloud Session is not connected to this request any more: ask it to request the secret again.');
    e.busy = true;
    try {
      addLiteralSecret(value);
      await writer(name, value);
    } catch (err) {
      e.busy = false;
      const msg = redact((err as Error).message ?? '').split(value).join('[redacted]');
      throw new SecretError(502, `Could not write ${target} in the cloud box: ${msg || 'write failed'}`);
    }
    // Also kept on this server, so the next box has it and nobody is asked again. A failure here never undoes the box write.
    let serverSaved = false;
    if (savesAtServer(name)) {
      try {
        saveServerSecret(name, value);
        serverSaved = true;
      } catch (err) {
        console.error(`[secrets] could not save ${name} on the server:`, redact((err as Error).message).split(value).join('[redacted]'));
      }
    }
    const out: SecretOutcome = { saved: true, name, path: target, ...(serverSaved ? { serverSaved: true as const, note: SERVER_SAVED_NOTE } : {}) };
    this.finish(id, e, out);
    return out;
  }

  /** The caller stopped waiting (its tool call was interrupted). */
  close(id: string) {
    const e = this.entries.get(id);
    if (!e) return;
    this.entries.delete(id);
    for (const w of e.waiters) w('gone');
    this.changed();
  }

  get(id: string): SecretRequest | null {
    const e = this.live(id);
    return e && !e.outcome ? e.req : null;
  }

  /** The open requests of a Workspace, oldest first. */
  forWorkspace(workspaceId: string): SecretRequest[] {
    return [...this.entries.keys()]
      .map((id) => this.live(id))
      .filter((e): e is Entry => !!e && !e.outcome && e.req.workspaceId === workspaceId)
      .map((e) => e.req)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The entry. A caller not heard from for `STALE_MS` is gone: the request is detached (or, already answered, its outcome is told to the requester). */
  private live(id: string): Entry | null {
    const e = this.entries.get(id);
    if (!e) return null;
    if (!e.waiters.size && !e.detached && this.now() - e.lastPoll > STALE_MS) {
      if (e.outcome) {
        this.entries.delete(id);
        this.persist();
        this.notify(e.req, e.outcome);
        return null;
      }
      e.detached = true;
    }
    return e;
  }

  /** Looks at every request for a caller that went away (also runs from a timer). */
  sweep() {
    for (const id of [...this.entries.keys()]) this.live(id);
  }

  /**
   * Settle a request: a waiting caller gets it now; a detached request's requester is told; else it is kept for the
   * caller's next poll. The card goes either way. `quiet`: nobody is told (an old card replaced by a new ask).
   */
  private finish(id: string, e: Entry, out: SecretOutcome, quiet = false) {
    e.outcome = out;
    if (e.waiters.size) {
      const ws = [...e.waiters];
      e.waiters.clear();
      this.entries.delete(id);
      for (const w of ws) w(out);
    } else if (e.detached || quiet) {
      this.entries.delete(id);
      if (!quiet) this.notify(e.req, out);
    }
    this.changed();
  }

  private changed() {
    this.persist();
    this.onChange();
  }

  private take(id: string, e: Entry): SecretOutcome {
    this.entries.delete(id);
    this.persist();
    return e.outcome!;
  }
}

/** The one set of open requests (MCP routes, the Workspace agent's tool, the Needs-you feed). */
export const secretRequests = new SecretRequests();

/** What the agent's tool returns: never the value. */
export function toolResult(o: SecretOutcome | 'gone'): Record<string, unknown> {
  if (o === 'gone') return { cancelled: true, reason: 'the request is gone' };
  return 'saved' in o ? { saved: true, name: o.name, path: o.path, ...(o.serverSaved ? { serverSaved: true as const, note: o.note } : {}) } : { cancelled: true, name: o.name, ...(o.reason ? { reason: o.reason } : {}) };
}

/** Wait for a request to settle, polling in-process (a server-side waiter such as Prod watch's key connect). */
export async function waitFor(requests: SecretRequests, id: string): Promise<SecretOutcome | 'gone'> {
  for (;;) {
    const o = await requests.wait(id);
    if (o !== 'pending') return o;
  }
}

/**
 * The Workspace agent's tool: wait up to `INLINE_MS` for a quick answer, then detach. `{pending: true, id}` means the card
 * stays up and the agent gets a `[report]` when the user answers.
 */
export async function waitInline(requests: SecretRequests, id: string, ms = INLINE_MS): Promise<Record<string, unknown>> {
  const end = Date.now() + ms;
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) break;
    const o = await requests.wait(id, Math.min(POLL_MS, left));
    if (o !== 'pending') return toolResult(o);
  }
  const o = requests.detach(id);
  return o === 'pending' ? pendingResult(id) : toolResult(o);
}

/** What a tool returns when the user hasn't answered yet. */
export function pendingResult(id: string): Record<string, unknown> {
  return { pending: true, id, note: 'The card stays in Needs you until the user saves or cancels it. You will be told then (a [report] or a message in your pane) with {saved, name, path} or cancelled. Do not ask again; carry on with other work.' };
}
