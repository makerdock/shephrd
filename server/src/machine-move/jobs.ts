import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MigrationAssist, MigrationBlob, MigrationEstimate, MigrationJob, MigrationJobRequest, MigrationManifest, MigrationProblem, MigrationStep, MigrationStorage, MigrationUpload, RepoIdentity } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { db } from '../store/db.ts';
import { gb, neededFor } from './disk.ts';
import { MoveError } from './exports.ts';
import { sha256File } from './git-capture.ts';
import { newJournal, renamedOf, restoreGit, verifyGit, worktreePath, type RestoreJournal } from './git-restore.ts';
import { git, isNoSpace, MoveProblem, worktreesOf } from './git.ts';
import { repoIdentity } from './identity.ts';
import { CHUNK_BYTES, LIMITS, ManifestError, readManifest } from './manifest.ts';
import { importedEarlier, importOf, importRecords, type Places } from './records.ts';
import { blobPath, verify, type Verified } from './verify.ts';

/**
 * The destination's half: one durable job per project. Written to the database after every change; each step can run
 * again, and a restart or a retry goes on from the first one that isn't done.
 */

db.exec(`CREATE TABLE IF NOT EXISTS migration_jobs (
  id TEXT PRIMARY KEY, export_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, json TEXT NOT NULL
)`);

export const STEPS: MigrationStep[] = ['preflight', 'transfer', 'clone', 'restore', 'import', 'verify', 'receipt'];
const PROBLEM_STATE: Record<MigrationProblem['code'], MigrationJob['state']> = { disk: 'paused', auth: 'blocked', conflict: 'blocked', network: 'failed', verify: 'failed', internal: 'failed', incompatible: 'failed', checksum: 'waiting' };
const MAX_ASSISTS = 2;
/** What a step does, as the start of a sentence that says it failed. */
const STEP_WORDS: Record<MigrationStep, string> = {
  preflight: 'Checking the free space', transfer: 'Receiving the files', clone: 'Getting the repository from GitHub', restore: 'Putting back the branches, stashes and uncommitted work',
  import: 'Adding the records', verify: 'Checking that everything arrived', receipt: 'Writing the receipt',
};

/** A folder a job is cloning into. `made` says which folder it is, so one the user put there since is never taken for it. */
export interface Claim {
  dir: string;
  made: { dev: number; ino: number; birthtimeMs: number } | null;
}

/** What a clone came to. `fresh` when this job made it. */
export interface Checkout {
  root: string;
  fresh: boolean;
}

export interface JobHost {
  dataDir: string;
  server: () => { id: string; name: string };
  placesOf: (root: string) => Places;
  storage: () => Promise<MigrationStorage>;
  artifactsDir: (workspaceId: string) => string;
  uploadsDir: (workspaceId: string) => string;
  /** Adds the Workspace's playbook override when it has none. */
  addPlaybook: (workspaceId: string, text: string) => boolean;
  /**
   * The repo's checkout here, found or cloned with this machine's login. `claim` is called before the folder is made and
   * again with which folder it is once it is there; `claimed` is what an earlier try recorded. Throws `MoveProblem`.
   */
  checkout: (repo: RepoIdentity, o: { claimed: Claim | null; claim: (c: Claim | null) => void; signal: AbortSignal; progress: (fraction: number) => void }) => Promise<Checkout>;
  /** Opens a Workspace on `root`, or finds the one open there. */
  openWorkspace: (root: string) => Promise<string>;
  /** Starts an agent in the checkout with this brief → its pane. Null when this machine has none that can be held to the rules. */
  startAssist: ((o: { jobId: string; root: string; workspaceId: string; brief: string }) => Promise<string>) | null;
  promptAssist: (paneId: string, text: string) => Promise<void>;
  /** The agent's state; null when its pane is gone. */
  assistStatus: (paneId: string) => 'working' | 'idle' | null;
  /** How often an assist is looked at (default 5 s). */
  assistPollMs?: number;
}

interface Stored {
  wire: MigrationJob;
  request: MigrationJobRequest;
  manifestStored: boolean;
  /** Recorded before it is made. */
  clone: Claim | null;
  fresh: { branch: string | null; head: string | null } | null;
  restore: RestoreJournal;
  /** Files this job placed (or was placing), for a cancel before the import. */
  placed: string[];
}

class Stopped extends Error {}

export class Jobs {
  private host: JobHost;
  private all = new Map<string, Stored>();
  private running = new Map<string, { promise: Promise<void>; stop: AbortController; want: 'pause' | 'cancel' | null }>();
  private locks = new Map<string, Promise<unknown>>();
  private uploading = new Set<string>();
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(host: JobHost) {
    this.host = host;
    for (const r of db.prepare(`SELECT id, json FROM migration_jobs ORDER BY created_at`).all() as { id: string; json: string }[]) this.all.set(r.id, JSON.parse(r.json) as Stored);
  }

  /** After a restart: a running job goes on, and an assist nobody is waiting for is checked at once. */
  resume() {
    for (const s of this.all.values()) {
      this.recount(s);
      const a = s.wire.assist;
      if (a && (a.state === 'starting' || a.state === 'working' || a.state === 'checking')) void this.checkAssist(s);
      else if (s.wire.state === 'running') this.run(s);
    }
  }

  /** What is on disk, for a job still receiving: a file can land just before the server stops. */
  private recount(s: Stored) {
    if (s.wire.step !== 'transfer' || s.wire.state === 'cancelled') return;
    const file = path.join(this.dir(s.wire.id), 'manifest.json');
    if (!s.manifestStored && fs.existsSync(file)) this.acceptManifest(s, file);
    const m = this.manifestOf(s);
    if (!m) return;
    s.wire.blobsStored = [...new Set(m.blobs.map((b) => b.sha256))].filter((x) => fs.existsSync(this.blobFile(s, x)));
    this.save(s);
  }

  /** Resolves when no job is running (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.promise));
  }

  list(): MigrationJob[] {
    return [...this.all.values()].map((s) => s.wire).reverse();
  }

  get(id: string): MigrationJob {
    return this.stored(id).wire;
  }

  private stored(id: string): Stored {
    const s = this.all.get(id);
    if (!s) throw new MoveError(404, 'There is no such move here.');
    return s;
  }

  private dir(id: string) {
    return path.join(this.host.dataDir, 'migration', 'jobs', id);
  }

  private save(s: Stored) {
    s.wire.updatedAt = Date.now();
    const m = this.manifestOf(s);
    if (m) s.wire.renamedBranches = renamedOf(m.git, s.restore);
    db.prepare(`INSERT INTO migration_jobs (id, export_id, created_at, json) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json`).run(s.wire.id, s.wire.exportId, s.wire.createdAt, JSON.stringify(s));
  }

  private manifests = new Map<string, MigrationManifest>();
  private manifestOf(s: Stored): MigrationManifest | null {
    if (!s.manifestStored) return null;
    let m = this.manifests.get(s.wire.id);
    if (!m) {
      const file = path.join(this.dir(s.wire.id), 'manifest.json');
      if (!fs.existsSync(file)) return null;
      m = JSON.parse(fs.readFileSync(file, 'utf8')) as MigrationManifest;
      this.manifests.set(s.wire.id, m);
    }
    return m;
  }

  // ---- Asking ------------------------------------------------------------------------------------------------------

  async create(input: unknown): Promise<MigrationJob> {
    const request = readRequest(input);
    const id = `move_${createHash('sha256').update(`${request.exportId}\0${request.repo.key}`).digest('hex').slice(0, 24)}`;
    const known = [...this.all.values()].find((s) => s.wire.exportId === request.exportId);
    if (known) {
      if (known.wire.id !== id || known.request.manifestSha256 !== request.manifestSha256 || known.request.manifestBytes !== request.manifestBytes) throw new MoveError(409, 'This export is already here with different contents. Scan the project again.');
      return known.wire;
    }
    const now = Date.now();
    const wire: MigrationJob = {
      id, exportId: request.exportId, name: request.name, repo: request.repo, state: 'running', step: 'preflight', done: [], progress: null, problem: null, assist: null, estimate: request.estimate,
      storage: null, blobsStored: [], workspaceId: null, root: null, renamedBranches: [], receipt: null, createdAt: now, updatedAt: now,
    };
    const s: Stored = { wire, request, manifestStored: false, clone: null, fresh: null, restore: newJournal(), placed: [] };
    this.all.set(id, s);
    this.save(s);
    fs.mkdirSync(path.join(this.dir(id), 'blobs'), { recursive: true, mode: 0o700 });
    this.run(s);
    await this.running.get(id)?.promise;
    return wire;
  }

  async start(id: string): Promise<MigrationJob> {
    const s = this.stored(id);
    if (s.wire.state === 'running' || s.wire.state === 'done') return s.wire;
    if (s.wire.state !== 'waiting' || s.wire.step !== 'transfer') throw new MoveError(409, 'This move isn’t waiting to start.');
    const m = this.manifestOf(s);
    if (!m) throw new MoveError(409, 'The project’s records haven’t arrived yet.');
    const left = m.blobs.filter((b) => !s.wire.blobsStored.includes(b.sha256)).length;
    if (left) throw new MoveError(409, `${left} file${left === 1 ? ' hasn’t' : 's haven’t'} arrived yet.`);
    s.wire.done.push('transfer');
    s.wire.step = 'clone';
    this.go(s);
    return s.wire;
  }

  async retry(id: string): Promise<MigrationJob> {
    const s = this.stored(id);
    if (s.wire.state === 'running' || s.wire.state === 'waiting' || s.wire.state === 'done') return s.wire;
    if (this.assisting(s)) throw new MoveError(409, 'An agent is working on this move. Wait for it, or cancel.');
    if (s.wire.state === 'cancelled') {
      s.wire.done = [];
      s.wire.blobsStored = [];
      s.manifestStored = false;
      this.manifests.delete(id);
      fs.mkdirSync(path.join(this.dir(id), 'blobs'), { recursive: true, mode: 0o700 });
    }
    s.wire.assist = null;
    this.go(s);
    await this.settleQuick(s);
    return s.wire;
  }

  /** The short first steps finish within the request; a long one is left running. */
  private async settleQuick(s: Stored) {
    const step = STEPS.find((x) => !s.wire.done.includes(x));
    if (step === 'preflight' || step === 'transfer') await this.running.get(s.wire.id)?.promise;
  }

  private go(s: Stored) {
    s.wire.state = 'running';
    s.wire.problem = null;
    this.save(s);
    this.run(s);
  }

  async pause(id: string): Promise<MigrationJob> {
    const s = this.stored(id);
    const r = this.running.get(id);
    if (s.wire.state === 'paused') return s.wire;
    if (s.wire.state === 'running' && r) {
      r.want ??= 'pause';
      return s.wire;
    }
    if (s.wire.state !== 'waiting') throw new MoveError(409, 'Only a move that is under way can be paused.');
    s.wire.state = 'paused';
    this.save(s);
    return s.wire;
  }

  async cancel(id: string): Promise<MigrationJob> {
    const s = this.stored(id);
    if (s.wire.state === 'cancelled') return s.wire;
    const imported = () => s.wire.done.includes('import') || importOf(s.wire.exportId) !== null;
    const tooLate = () => new MoveError(409, 'The project is already on this machine, so the move can only go on.');
    if (imported()) throw tooLate();
    const r = this.running.get(id);
    if (r) {
      r.want = 'cancel';
      r.stop.abort();
      await r.promise;
      if (imported()) throw tooLate();
    }
    this.endAssist(s, 'The move was cancelled.');
    // Its own staging and files only: a checkout, branch, ref or worktree stays.
    for (const file of s.placed) this.unplace(s, file);
    s.placed = [];
    fs.rmSync(this.dir(id), { recursive: true, force: true });
    s.manifestStored = false;
    this.manifests.delete(id);
    Object.assign(s.wire, { state: 'cancelled', problem: null, blobsStored: [], progress: null });
    this.save(s);
    return s.wire;
  }

  // ---- Receiving ---------------------------------------------------------------------------------------------------

  private receiving(s: Stored) {
    return s.wire.state === 'waiting' && s.wire.step === 'transfer';
  }

  async putManifest(id: string, offset: number, chunk: Buffer): Promise<MigrationUpload> {
    const s = this.stored(id);
    const file = path.join(this.dir(id), 'manifest.json');
    const out = await this.put(s, file, { sha256: s.request.manifestSha256, bytes: s.request.manifestBytes }, offset, chunk);
    if (out.complete && !s.manifestStored) this.acceptManifest(s, file);
    return out;
  }

  async putBlob(id: string, sha256: string, offset: number, chunk: Buffer): Promise<MigrationUpload> {
    const s = this.stored(id);
    const m = this.manifestOf(s);
    if (!m) throw new UploadRefused('The project’s records haven’t arrived yet.', 0, false);
    const blob = m.blobs.find((b) => b.sha256 === sha256);
    if (!blob) throw new MoveError(404, 'This project has no such file.');
    const out = await this.put(s, this.blobFile(s, sha256), blob, offset, chunk);
    if (out.complete && !s.wire.blobsStored.includes(sha256)) {
      s.wire.blobsStored.push(sha256);
      s.wire.progress = this.received(s);
      s.wire.problem = null;
      this.save(s);
    }
    return out;
  }

  private received(s: Stored): number {
    const all = new Map((this.manifestOf(s)?.blobs ?? []).map((b) => [b.sha256, b.bytes]));
    const total = [...all.values()].reduce((a, b) => a + b, 0);
    if (!all.size) return s.manifestStored ? 1 : 0;
    return total ? s.wire.blobsStored.reduce((n, x) => n + (all.get(x) ?? 0), 0) / total : 1;
  }

  private blobFile(s: Stored, sha256: string) {
    return path.join(this.dir(s.wire.id), 'blobs', sha256);
  }

  /** One chunk onto `<file>.part`; the stored length is that file's, so it survives a restart. */
  private async put(s: Stored, file: string, want: { sha256: string; bytes: number }, offset: number, chunk: Buffer): Promise<MigrationUpload> {
    const part = `${file}.part`;
    const size = (f: string) => fs.lstatSync(f, { throwIfNoEntry: false })?.size ?? null;
    const complete = size(file) !== null;
    const stored = complete ? want.bytes : (size(part) ?? 0);
    if (complete && offset === stored && !chunk.length) return { stored, complete };
    if (!this.receiving(s)) throw new UploadRefused('This move isn’t receiving files now.', stored, complete);
    if (complete || offset !== stored) throw new UploadRefused('The next chunk starts elsewhere.', stored, complete);
    if (this.uploading.has(file)) throw new UploadRefused('Another upload of this file is under way.', stored, complete);
    if (chunk.length > CHUNK_BYTES) throw new MoveError(413, 'A chunk is at most 4 MB.');
    if (stored + chunk.length > want.bytes) throw new MoveError(422, 'That is more than this file’s size.');
    if (!chunk.length && want.bytes > 0) throw new MoveError(400, 'An empty chunk.');
    this.uploading.add(file);
    try {
      fs.mkdirSync(path.dirname(part), { recursive: true, mode: 0o700 });
      try {
        await fs.promises.appendFile(part, chunk, { mode: 0o600, flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW });
      } catch (err) {
        if (!isNoSpace(err)) throw err;
        // Half a chunk may be in: the length on disk is still where the next one goes.
        this.settle(s, new MoveProblem('disk', 'The disk filled up while receiving the project. Free some space and go on.'));
        throw new MoveError(507, 'The disk there is full.');
      }
      const now = stored + chunk.length;
      if (now < want.bytes) return { stored: now, complete: false };
      if ((await sha256File(part)) !== want.sha256) {
        fs.rmSync(part, { force: true });
        s.wire.problem = new MoveProblem('checksum', 'A file arrived damaged. It is being sent again.').problem;
        this.save(s);
        throw new BadChecksum(s.wire.problem);
      }
      fs.renameSync(part, file);
      return { stored: now, complete: true };
    } finally {
      this.uploading.delete(file);
    }
  }

  /** The manifest is here and is what was announced: is it one this server may import? */
  private acceptManifest(s: Stored, file: string) {
    let m: MigrationManifest;
    try {
      m = readManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
      if (m.exportId !== s.request.exportId || m.repo.key !== s.request.repo.key) throw new ManifestError('This export can’t be used: it is for another project.');
    } catch (err) {
      fs.rmSync(file, { force: true });
      return this.settle(s, new MoveProblem('incompatible', err instanceof ManifestError ? err.message : 'This export can’t be used: it isn’t readable.'));
    }
    s.manifestStored = true;
    this.manifests.set(s.wire.id, m);
    // Nothing to send for an empty file.
    for (const b of m.blobs) {
      if (b.bytes !== 0 || s.wire.blobsStored.includes(b.sha256) || b.sha256 !== EMPTY) continue;
      fs.writeFileSync(this.blobFile(s, b.sha256), '', { mode: 0o600 });
      s.wire.blobsStored.push(b.sha256);
    }
    s.wire.problem = null;
    const bad = this.conflictOf(m);
    if (bad) return this.settle(s, bad);
    this.save(s);
  }

  private conflictOf(m: MigrationManifest): MoveProblem | null {
    if (m.source.serverId === this.host.server().id) return new MoveProblem('conflict', 'This project comes from this same machine.');
    if (importedEarlier(m.source.serverId, m.workspace.id, m.exportId)) return new MoveProblem('conflict', 'This project was already moved to this machine once. Moving it again would bring every card twice.');
    return null;
  }

  // ---- Running -----------------------------------------------------------------------------------------------------

  private run(s: Stored) {
    const id = s.wire.id;
    const last = this.running.get(id);
    // Still on its way out (it just paused or began to wait): go on once it has ended.
    if (last) {
      void last.promise.then(() => {
        if (s.wire.state === 'running') this.run(s);
      });
      return;
    }
    const r = { promise: Promise.resolve(), stop: new AbortController(), want: null as 'pause' | 'cancel' | null };
    this.running.set(id, r);
    r.promise = this.steps(s, r)
      .catch((err: unknown) => {
        if (r.want === 'cancel' || err instanceof Stopped) return;
        if (!(err instanceof MoveProblem)) console.error(`[machine-move] ${id} ${s.wire.step} failed:`, redact((err as Error)?.stack ?? String(err)));
        this.settle(s, err instanceof MoveProblem ? err : isNoSpace(err) ? new MoveProblem('disk', 'The disk is full. Free some space and go on.') : new MoveProblem('internal', `${STEP_WORDS[s.wire.step]} failed: ${(err as Error).message}`));
      })
      .finally(() => this.running.delete(id));
  }

  private settle(s: Stored, p: MoveProblem) {
    s.wire.state = PROBLEM_STATE[p.code];
    s.wire.problem = p.problem;
    s.wire.progress = null;
    this.save(s);
  }

  private async steps(s: Stored, r: { stop: AbortController; want: 'pause' | 'cancel' | null }): Promise<void> {
    const check = () => {
      if (r.want === 'cancel') throw new Stopped();
      if (r.want === 'pause') {
        s.wire.state = 'paused';
        s.wire.progress = null;
        this.save(s);
        throw new Stopped();
      }
    };
    let locked = false;
    let release = () => {};
    try {
      for (const step of STEPS) {
        if (s.wire.done.includes(step)) continue;
        check();
        s.wire.step = step;
        s.wire.progress = null;
        this.save(s);
        if (step === 'transfer') {
          const bad = this.manifestOf(s) && this.conflictOf(this.manifestOf(s)!);
          if (bad) throw bad;
          s.wire.state = 'waiting';
          this.recount(s);
          s.wire.progress = this.received(s);
          return this.save(s);
        }
        // Two exports of one repo share a checkout and a Workspace here: one at a time.
        if (!locked && step !== 'preflight') {
          release = await this.lock(s.wire.repo.key, r.stop.signal);
          locked = true;
          check();
        }
        await this.checkSpace(s, step);
        await this.step(s, step, check, r.stop.signal);
        s.wire.done.push(step);
        if (step === 'receipt') s.wire.state = 'done';
        s.wire.progress = null;
        this.save(s);
        if (step === 'receipt') fs.rmSync(path.join(this.dir(s.wire.id), 'blobs'), { recursive: true, force: true });
      }
    } finally {
      release();
    }
  }

  private async lock(key: string, signal: AbortSignal): Promise<() => void> {
    const before = this.locks.get(key) ?? Promise.resolve();
    let release = () => {};
    const mine = new Promise<void>((r) => (release = r));
    this.locks.set(key, before.then(() => mine));
    const aborted = new Promise<never>((_r, reject) => signal.addEventListener('abort', () => reject(new Stopped()), { once: true }));
    try {
      await Promise.race([before, aborted]);
    } catch (err) {
      release();
      throw err;
    }
    return release;
  }

  private async checkSpace(s: Stored, step: MigrationStep) {
    s.wire.storage = await this.host.storage();
    const staged = s.wire.blobsStored.length ? (this.manifestOf(s)?.blobs ?? []).filter((b) => s.wire.blobsStored.includes(b.sha256)).reduce((n, b) => n + b.bytes, 0) : 0;
    let need = neededFor(step, s.wire.estimate, staged);
    // The clone and the worktrees are there already.
    if (step === 'clone' && s.clone && s.fresh) need -= s.wire.estimate.cloneBytes;
    if (s.wire.storage.freeBytes < need) throw new MoveProblem('disk', `${this.host.server().name} has ${gb(s.wire.storage.freeBytes)} free and the project needs about ${gb(need)}. Free some space and go on.`);
  }

  private async step(s: Stored, step: MigrationStep, check: () => void, signal: AbortSignal): Promise<void> {
    switch (step) {
      case 'clone':
        return this.clone(s, signal);
      case 'restore':
        return this.restore(s, check);
      case 'import':
        return this.import(s, check);
      case 'verify': {
        const v = await this.verified(s);
        if (v.missing.length) throw new MoveProblem('verify', `Some of the project isn’t here: ${v.missing.slice(0, 8).join('; ')}${v.missing.length > 8 ? '; …' : ''}.`);
        return;
      }
      case 'receipt': {
        const v = await this.verified(s);
        if (v.missing.length) throw new MoveProblem('verify', `Some of the project isn’t here: ${v.missing.slice(0, 8).join('; ')}.`);
        const server = this.host.server();
        s.wire.receipt = { exportId: s.wire.exportId, manifestSha256: s.request.manifestSha256, destination: { serverId: server.id, name: server.name }, workspaceId: s.wire.workspaceId!, counts: v.counts, blobs: v.blobs, heads: v.heads, verifiedAt: Date.now() };
      }
    }
  }

  private async clone(s: Stored, signal: AbortSignal): Promise<void> {
    const out = await this.host.checkout(s.wire.repo, {
      claimed: s.clone,
      claim: (c) => {
        s.clone = c;
        this.save(s);
      },
      signal,
      progress: (f) => {
        s.wire.progress = f;
      },
    });
    s.wire.root = out.root;
    if (out.fresh && !s.fresh) {
      const branch = (await git(out.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).out.trim() || null;
      s.fresh = { branch, head: (await git(out.root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).out.trim() || null };
    }
    this.save(s);
    s.wire.workspaceId = importOf(s.wire.exportId)?.workspaceId ?? (await this.host.openWorkspace(out.root));
    this.save(s);
  }

  private work(s: Stored) {
    const dir = path.join(this.dir(s.wire.id), 'tmp');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }

  private ctx(s: Stored) {
    const m = this.manifestOf(s);
    if (!m || !s.wire.root || !s.wire.workspaceId) throw new MoveProblem('internal', 'This move lost its files. Cancel it and start again.');
    return { m, root: s.wire.root, workspaceId: s.wire.workspaceId, places: this.host.placesOf(s.wire.root) };
  }

  private async restore(s: Stored, check: () => void): Promise<void> {
    const { m, root, places } = this.ctx(s);
    await restoreGit({
      root, places, exportId: m.exportId, git: m.git, bundle: m.git.bundleSha256 ? this.blobFile(s, m.git.bundleSha256) : null,
      fresh: s.fresh, journal: s.restore, save: () => this.save(s), check, work: this.work(s),
    });
  }

  private async import(s: Stored, check: () => void): Promise<void> {
    const { m, root, places, workspaceId } = this.ctx(s);
    const prior = importOf(m.exportId);
    if (prior) s.wire.workspaceId = prior.workspaceId;
    else {
      const bad = this.conflictOf(m);
      if (bad) throw bad;
      for (const [n, b] of m.blobs.entries()) {
        check();
        await this.place(s, m, b, workspaceId);
        if (n % 50 === 0) s.wire.progress = n / m.blobs.length;
      }
      check();
    }
    const trees = await worktreesOf(root);
    check();
    const made = new Set(Object.values(s.restore.worktrees).map((w) => w.path));
    const branchHere = (b: string) => s.restore.branches[b] ?? b;
    // From here to the commit nothing is awaited, so a cancel comes before it or after it.
    const result = importRecords(m, s.request.manifestSha256, {
      workspaceId, places,
      addPlaybook: (t) => this.host.addPlaybook(workspaceId, t),
      closed: (d) => {
        if (typeof d.branch !== 'string' || !d.isWorktree || typeof d.cwd !== 'string') return;
        const renamed = branchHere(d.branch);
        const there = trees.find((t) => t.path === d.cwd || (fs.existsSync(String(d.cwd)) && fs.realpathSync(String(d.cwd)) === t.path));
        const ours = made.has(d.cwd);
        // Its own folder, or one nobody has: anything else here is the destination's, and is never opened for it.
        if (!ours && (renamed !== d.branch || (fs.existsSync(d.cwd) && there?.branch !== renamed))) d.cwd = freeFolder(places, renamed);
        d.branch = renamed;
      },
      handoffNote: (d) => this.handoffNote(s, m, places, d),
    });
    s.wire.workspaceId = result.workspaceId;
  }

  /** Where a Session's work is, when it isn't where the Session would look. Its document already has this machine's names. */
  private handoffNote(s: Stored, m: MigrationManifest, places: Places, d: Record<string, unknown>): string {
    const notes: string[] = [];
    const source = Object.entries(s.restore.branches).find(([, to]) => to === d.branch)?.[0] ?? d.branch;
    if (typeof d.branch === 'string' && source !== d.branch) notes.push(`Its branch ${String(source)} is called ${d.branch} here, because this machine already had another ${String(source)}.`);
    const n = m.git.worktrees.findIndex((w, i) => (d.isWorktree ? i > 0 && w.branch !== null && w.branch === source : i === 0) || (w.path !== null && worktreePath(w.path, places) === d.cwd));
    const kept = n >= 0 ? s.restore.wip[String(n)] : undefined;
    if (kept) notes.push(`Its uncommitted work was not put in a folder here. It is the last commit of the branch ${kept}.`);
    return notes.length ? `\n\nOn this machine: ${notes.join(' ')}` : '';
  }

  /** One file to its place: written elsewhere, then linked in, which never replaces a file or follows a link. */
  private async place(s: Stored, m: MigrationManifest, b: MigrationBlob, workspaceId: string): Promise<void> {
    const at = blobPath(m, b, workspaceId, this.host);
    if (!at) return;
    const file = path.join(at.base, at.rel);
    const conflict = () => new MoveProblem('conflict', `A different file is already at ${b.path} on this machine.`);
    let dir = at.base;
    fs.mkdirSync(dir, { recursive: true });
    for (const seg of ['', ...at.rel.split('/').slice(0, -1)]) {
      dir = path.join(dir, seg);
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!st) fs.mkdirSync(dir);
      else if (!st.isDirectory()) throw conflict();
    }
    const there = fs.lstatSync(file, { throwIfNoEntry: false });
    if (there) {
      if (there.isFile() && there.size === b.bytes && (await sha256File(file)) === b.sha256) return;
      throw conflict();
    }
    if (!s.placed.includes(file)) {
      s.placed.push(file);
      this.save(s);
    }
    const tmp = path.join(this.work(s), `blob-${b.sha256}`);
    fs.rmSync(tmp, { force: true });
    await fs.promises.copyFile(this.blobFile(s, b.sha256), tmp, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(tmp, 0o600);
    try {
      fs.linkSync(tmp, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw conflict();
      throw err;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** A placed file goes with a cancelled job, if it is still the one that was placed. */
  private unplace(s: Stored, file: string) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    const m = this.manifestOf(s);
    if (!st?.isFile() || !m || !s.wire.workspaceId) return;
    const b = m.blobs.find((x) => {
      const at = blobPath(m, x, s.wire.workspaceId!, this.host);
      return at !== null && path.join(at.base, at.rel) === file;
    });
    if (!b || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== b.sha256) return;
    fs.rmSync(file);
    // The folders it was in, while they are empty.
    const stop = [this.host.artifactsDir(s.wire.workspaceId), this.host.uploadsDir(s.wire.workspaceId)];
    for (let dir = path.dirname(file); !stop.includes(dir) && stop.some((x) => dir.startsWith(`${x}/`)); dir = path.dirname(dir)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        break;
      }
    }
  }

  private verified(s: Stored): Promise<Verified> {
    const { m, root, places, workspaceId } = this.ctx(s);
    return verify({ manifest: m, manifestSha256: s.request.manifestSha256, workspaceId, root, places, journal: s.restore, work: this.work(s), artifactsDir: this.host.artifactsDir, uploadsDir: this.host.uploadsDir });
  }

  // ---- The agent fallback ------------------------------------------------------------------------------------------

  private assisting(s: Stored) {
    return s.wire.assist !== null && s.wire.assist.state !== 'solved' && s.wire.assist.state !== 'gave-up';
  }

  async assist(id: string): Promise<MigrationJob> {
    const s = this.stored(id);
    if (this.assisting(s)) return s.wire;
    if (s.wire.state !== 'failed' || (s.wire.step !== 'restore' && s.wire.step !== 'verify') || !s.wire.root || !s.wire.workspaceId) throw new MoveError(409, 'An agent can help only when restoring or verifying failed.');
    if (!this.host.startAssist) throw new MoveError(409, 'No agent on this machine can be held to the rules for this (it needs Claude Code).');
    s.wire.assist = { state: 'starting', step: s.wire.step, paneId: null, attempts: 0, maxAttempts: MAX_ASSISTS, note: null };
    this.save(s);
    try {
      s.wire.assist.paneId = await this.host.startAssist({ jobId: id, root: s.wire.root, workspaceId: s.wire.workspaceId, brief: assistBrief(s.wire) });
      if (!this.assisting(s)) return s.wire;
      s.wire.assist.state = 'working';
      this.save(s);
      this.watch(s);
    } catch (err) {
      this.endAssist(s, `The agent didn’t start: ${(err as Error).message}`);
    }
    return s.wire;
  }

  private endAssist(s: Stored, note: string) {
    clearTimeout(this.timers.get(s.wire.id));
    this.timers.delete(s.wire.id);
    if (!this.assisting(s)) return;
    Object.assign(s.wire.assist as MigrationAssist, { state: 'gave-up', note: redact(note) });
    this.save(s);
  }

  /** Until it has been seen working and is idle again, or idle for a while, or gone. */
  private watch(s: Stored) {
    const ms = this.host.assistPollMs ?? 5000;
    let worked = false;
    let quiet = 0;
    const tick = () => {
      if (!this.assisting(s)) return;
      const status = s.wire.assist?.paneId ? this.host.assistStatus(s.wire.assist.paneId) : null;
      if (status === 'working') {
        worked = true;
        quiet = 0;
      } else quiet++;
      if (status === null ? quiet >= 3 : status === 'idle' && quiet >= (worked ? 2 : 24)) return void this.checkAssist(s);
      const t = setTimeout(tick, ms);
      t.unref();
      this.timers.set(s.wire.id, t);
    };
    tick();
  }

  /** The same check the step itself makes. What the agent says about it is never read. */
  private async checkAssist(s: Stored): Promise<void> {
    const a = s.wire.assist!;
    a.state = 'checking';
    a.attempts++;
    this.save(s);
    let why: string;
    const release = await this.lock(s.wire.repo.key, new AbortController().signal);
    try {
      if (a.step === 'restore') {
        await this.restore(s, () => {
          if (a.state !== 'checking') throw new Stopped();
        });
        const { m, root } = this.ctx(s);
        const missing = (await verifyGit({ root, git: m.git, journal: s.restore, work: this.work(s) })).missing;
        why = missing.length ? `Still missing: ${missing.slice(0, 8).join('; ')}` : '';
      } else {
        const missing = (await this.verified(s)).missing;
        why = missing.length ? `Still missing: ${missing.slice(0, 8).join('; ')}` : '';
      }
    } catch (err) {
      why = (err as Error).message;
    } finally {
      release();
    }
    if ((a.state as string) !== 'checking') return;
    if (!why) {
      a.state = 'solved';
      a.note = null;
      // The step itself runs once more on the way: only its own check marks it done.
      return this.go(s);
    }
    a.note = redact(why);
    const gone = !a.paneId || this.host.assistStatus(a.paneId) === null;
    if (a.attempts >= a.maxAttempts || gone) {
      a.state = 'gave-up';
      return this.save(s);
    }
    a.state = 'working';
    this.save(s);
    try {
      await this.host.promptAssist(a.paneId!, `The check failed again. ${a.note}\nThe same rules hold. Try once more, then stop.`);
      this.watch(s);
    } catch (err) {
      this.endAssist(s, `The agent couldn’t be reached: ${(err as Error).message}`);
    }
  }
}

/** A worktree path under the worktrees folder that nothing is at. */
function freeFolder(places: Places, branch: string): string {
  const base = path.join(places.worktrees ?? places.home, branch.replace(/\//g, '-'));
  let at = base;
  for (let n = 2; fs.lstatSync(at, { throwIfNoEntry: false }); n++) at = `${base}-${n}`;
  return at;
}

export function assistBrief(job: MigrationJob): string {
  return [
    `A project was moved to this machine and the step "${job.step}" failed. Move: ${job.id}. Repository: ${job.root}.`,
    `The error: ${redact(job.problem?.message ?? 'unknown')}`,
    'Find out why in this repository and fix it here, so that the same step passes when it is run again. It is run again by itself when you stop; what you say about it is not read.',
    'Rules: do not sign in to anything. Do not answer or approve anything on the user’s behalf. Do not push, and do not contact any remote. Do not delete a branch, stash, worktree or file that holds work. Change nothing outside this repository and its worktrees. If you need any of that, stop and say what the user must do.',
  ].join('\n\n');
}

const EMPTY = createHash('sha256').digest('hex');

export class UploadRefused extends MoveError {
  upload: MigrationUpload;
  constructor(message: string, stored: number, complete: boolean) {
    super(409, message);
    this.upload = { stored, complete };
  }
}

export class BadChecksum extends MoveError {
  problem: MigrationProblem;
  constructor(problem: MigrationProblem) {
    super(422, problem.message);
    this.problem = problem;
  }
}

function readRequest(input: unknown): MigrationJobRequest {
  const bad = (): never => {
    throw new MoveError(400, 'That isn’t a move request.');
  };
  const r = (input ?? {}) as MigrationJobRequest;
  if (typeof r.exportId !== 'string' || !/^[0-9a-f]{32}$/.test(r.exportId) || typeof r.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.manifestSha256)) bad();
  if (!Number.isSafeInteger(r.manifestBytes) || r.manifestBytes <= 0) bad();
  if (r.manifestBytes > LIMITS.manifestBytes) throw new MoveError(413, 'This project’s records are too large.');
  const repo = repoIdentity(`https://${typeof r.repo?.key === 'string' ? r.repo.key : ''}`);
  if (!repo || repo.key !== r.repo.key || repo.owner !== r.repo.owner || repo.repo !== r.repo.repo) bad();
  if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 400) bad();
  const keys = ['sourceUsageBytes', 'blobBytes', 'stagingBytes', 'cloneBytes', 'worktreeBytes', 'headroomBytes', 'requiredBytes'] as const;
  if (!r.estimate || !keys.every((k) => Number.isSafeInteger(r.estimate[k]) && r.estimate[k] >= 0)) bad();
  const estimate = Object.fromEntries(keys.map((k) => [k, r.estimate[k]])) as unknown as MigrationEstimate;
  return { exportId: r.exportId, manifestSha256: r.manifestSha256, manifestBytes: r.manifestBytes, repo: repo!, name: redact(r.name.trim()), estimate };
}

