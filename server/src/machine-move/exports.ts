import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MigrationBlob, MigrationBlocker, MigrationExclusion, MigrationExport, MigrationHandoff, MigrationManifest, MigrationReceipt, RepoIdentity } from '@shephrd/shared';
import { redact } from '../redact.ts';
import { db } from '../store/db.ts';
import { estimateOf } from './disk.ts';
import { captureGit, changedSince, sha256File, sourceState, type Capture } from './git-capture.ts';
import { isNoSpace, MoveProblem, worktreesOf } from './git.ts';
import { handoffText, type HandoffParts } from './handoff.ts';
import { storedRoot, type OpenWorkspace } from './inventory.ts';
import { BUNDLE_PATH, canonical, CHUNK_BYTES, FORMAT, LIMITS, ManifestError, readManifest, RECEIPT_BYTES, safeRelative, VERSION } from './manifest.ts';
import { exportRecords, placesOut, type LiveSession, type Places } from './records.ts';

/**
 * The source's half: a project scanned and staged once, served as the bytes that were staged, and put away only for a
 * receipt that matches it while nothing has changed. Deletes nothing of the user's.
 */

db.exec(`CREATE TABLE IF NOT EXISTS migration_exports (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL
)`);

export class MoveError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(redact(message));
    this.status = status;
  }
}

export interface ExportHost {
  dataDir: string;
  server: () => { id: string; name: string };
  open: () => OpenWorkspace[];
  placesOf: (root: string | null) => Places;
  identity: (root: string) => Promise<RepoIdentity | null>;
  /** The Workspace's open Sessions and Projects (not its own agent). */
  live: (workspaceId: string) => LiveSession[];
  /** Names of its agents that are mid-turn or waiting on an approval. */
  busy: (workspaceId: string) => string[];
  handoff: (s: LiveSession) => Promise<HandoffParts>;
  playbookOverride: (workspaceId: string) => string | null;
  artifactsDir: (workspaceId: string) => string;
  uploadsDir: (workspaceId: string) => string;
  /** Archives list items (restorable): only these, the Projects the manifest moved, never one started since. */
  archive: (workspaceId: string, orchestratorIds: string[]) => void;
  freeBytes: (dir: string) => Promise<number>;
}

interface StagedFile {
  file: string;
  bytes: number;
  /** Null for a copy of our own. */
  mtimeMs: number | null;
}

interface Stored {
  wire: MigrationExport;
  root: string | null;
  /** Replaced by a newer scan: kept for its id, left out of the list. */
  superseded: boolean;
}

const CHANGED = 'The project changed since it was scanned. Scan it again.';

/** What a destination must report: every row, file, branch, stash and snapshot of the manifest. */
export function expectedReceipt(m: MigrationManifest): Pick<MigrationReceipt, 'counts' | 'blobs' | 'heads'> {
  return {
    counts: Object.fromEntries(m.records.map((r) => [r.table, r.rows.length])),
    blobs: m.blobs.length,
    heads: Object.fromEntries([
      ...m.git.branches.map((b) => [b.name, b.head]),
      ...m.git.stashes.map((s) => [`stash@{${s.position}}`, s.commit]),
      ...m.git.worktrees.flatMap((w, n) => (w.tree ? [[`wip@{${n}}`, w.tree]] : [])),
    ]),
  };
}

export class Exports {
  private host: ExportHost;
  private all = new Map<string, Stored>();
  private queue: Promise<void> = Promise.resolve();

  constructor(host: ExportHost) {
    this.host = host;
    for (const r of db.prepare(`SELECT id, json FROM migration_exports ORDER BY created_at`).all() as { id: string; json: string }[]) this.all.set(r.id, JSON.parse(r.json) as Stored);
  }

  /** A scan cut short by a restart starts over. */
  resume() {
    for (const s of this.all.values()) if (s.wire.state === 'scanning') this.enqueue(s.wire.exportId);
  }

  /** Resolves when nothing is being scanned (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  list(): MigrationExport[] {
    return [...this.all.values()].filter((s) => !s.superseded).map((s) => s.wire).reverse();
  }

  get(id: string): MigrationExport {
    return this.stored(id).wire;
  }

  private stored(id: string): Stored {
    const s = this.all.get(id);
    if (!s) throw new MoveError(404, 'There is no such export here.');
    return s;
  }

  private dir(id: string) {
    return path.join(this.host.dataDir, 'migration', 'exports', id);
  }

  private save(s: Stored) {
    s.wire.updatedAt = Date.now();
    db.prepare(`INSERT INTO migration_exports (id, workspace_id, created_at, json) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json`).run(s.wire.exportId, s.wire.workspaceId, s.wire.createdAt, JSON.stringify(s));
  }

  start(workspaceIds: unknown): MigrationExport[] {
    if (!Array.isArray(workspaceIds) || !workspaceIds.length || workspaceIds.length > 500 || !workspaceIds.every((w) => typeof w === 'string' && /^[\w-]{1,64}$/.test(w))) throw new MoveError(400, 'workspaceIds must be a list of Workspace ids.');
    const known = new Map(this.host.open().map((w) => [w.id, w] as const));
    const wanted = [...new Set(workspaceIds as string[])].map((id) => {
      const ws = known.get(id);
      const stored = storedRoot(id);
      if (!ws && stored === undefined) throw new MoveError(404, `There is no Workspace ${id} here.`);
      return { id, root: ws?.root ?? stored ?? null, name: ws?.name ?? (stored ? path.basename(stored) : id) };
    });
    return wanted.map(({ id, root, name }) => {
      const last = [...this.all.values()].filter((s) => s.wire.workspaceId === id && !s.superseded).pop();
      if (last && last.wire.state !== 'blocked' && last.wire.state !== 'failed') return last.wire;
      if (last) {
        last.superseded = true;
        this.save(last);
        this.dropStaging(last.wire.exportId);
      }
      const now = Date.now();
      const wire: MigrationExport = { exportId: randomBytes(16).toString('hex'), workspaceId: id, name, repo: null, state: 'scanning', blockers: [], error: null, manifestSha256: null, manifestBytes: 0, blobCount: 0, estimate: null, receipt: null, createdAt: now, updatedAt: now };
      const s: Stored = { wire, root, superseded: false };
      this.all.set(wire.exportId, s);
      this.save(s);
      this.enqueue(wire.exportId);
      return wire;
    });
  }

  private enqueue(id: string) {
    this.queue = this.queue.then(async () => {
      const s = this.all.get(id);
      if (!s || s.wire.state !== 'scanning') return;
      try {
        await this.scan(s);
      } catch (err) {
        console.error('[machine-move] scan failed:', redact((err as Error).stack ?? String(err)));
        if (this.deleted(s)) return;
        s.wire.state = 'failed';
        s.wire.error = err instanceof MoveProblem ? err.message : isNoSpace(err) ? 'The disk is full. Free up some space and scan again.' : 'Scanning this project failed. Try again.';
        this.dropStaging(id);
        this.save(s);
      }
    });
  }

  private deleted = (s: Stored) => s.wire.state !== 'scanning';

  private dropStaging(id: string) {
    fs.rmSync(this.dir(id), { recursive: true, force: true });
  }

  private async scan(s: Stored): Promise<void> {
    const { host } = this;
    const { wire, root } = s;
    const id = wire.workspaceId;
    const dir = this.dir(wire.exportId);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    const blockers: MigrationBlocker[] = [];
    const block = (kind: MigrationBlocker['kind'], message: string, paths: string[] = []) => void blockers.push({ kind, message: redact(message), paths: paths.map((p) => redact(p)) });
    const busy = () => {
      const names = host.busy(id);
      if (names.length && !blockers.some((b) => b.kind === 'agent-working')) block('agent-working', `An agent is working or waiting for an answer: ${names.slice(0, 5).join(', ')}. Wait until it is done.`);
    };
    busy();
    const there = !!root && fs.existsSync(root);
    if (!there) block('missing-folder', root ? `Its folder is gone: ${path.basename(root)}` : 'Shephrd doesn’t know which folder this was in.');
    wire.repo = there ? await host.identity(root) : null;
    if (there && !wire.repo) block('no-remote', 'Its folder has no GitHub remote.');

    let capture: Capture | null = null;
    const places = host.placesOf(root);
    if (there && wire.repo) {
      capture = await captureGit(root, { places, dir, free: () => host.freeBytes(dir) });
      blockers.push(...capture.blockers);
    }
    if (blockers.length || !capture) {
      if (this.deleted(s)) return;
      this.dropStaging(wire.exportId);
      Object.assign(wire, { state: 'blocked', blockers });
      return this.save(s);
    }

    const worktrees = await worktreesOf(root!);
    const realOf = (p: string) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
    const live = host.live(id).map((l) => {
      const n = worktrees.findIndex((w) => w.path === realOf(l.cwd));
      return n < 0 ? l : { ...l, isWorktree: n > 0, branch: worktrees[n]!.branch ?? l.branch };
    });
    const records = exportRecords(id, places, live);
    // The rows of the open Sessions are the last ones, in this order (each has an id of its own, made now).
    const closed = records.records.find((r) => r.table === 'closed_sessions')?.rows.slice(-live.length || Infinity) ?? [];
    const out = placesOut(places);
    const handoffs: MigrationHandoff[] = [];
    for (const [n, l] of live.entries()) handoffs.push({ closedSessionId: String(closed[n]!.id), text: out(handoffText(await host.handoff(l))) });

    const files = new Map<string, StagedFile>();
    const { blobs, exclusions } = await this.files(id, new Set(records.ids.artifacts), dir, files, block);
    if (capture.git.bundleSha256) {
      blobs.push({ sha256: capture.git.bundleSha256, bytes: capture.bundleBytes, kind: 'git-bundle', path: BUNDLE_PATH });
      files.set(capture.git.bundleSha256, { file: path.join(dir, BUNDLE_PATH), bytes: capture.bundleBytes, mtimeMs: null });
    }
    const manifest: MigrationManifest = {
      format: FORMAT, version: VERSION, exportId: wire.exportId, createdAt: Date.now(), source: { serverId: host.server().id, name: host.server().name.slice(0, 400) }, repo: wire.repo!,
      workspace: { id, name: wire.name.slice(0, 400), archived: !host.open().some((w) => w.id === id) },
      ids: records.ids, records: records.records, playbookOverride: redact(host.playbookOverride(id)), blobs,
      exclusions: cap([...records.exclusions, ...capture.exclusions, ...exclusions]), git: capture.git, handoffs,
    };
    const bytes = Buffer.from(canonical(manifest));
    if (bytes.length > LIMITS.manifestBytes) block('too-large', 'Its records are too large to move in one project.');
    else {
      try {
        readManifest(JSON.parse(bytes.toString('utf8')));
      } catch (err) {
        if (!(err instanceof ManifestError)) throw err;
        block('too-large', err.message);
      }
    }
    const receipt: MigrationReceipt = { exportId: wire.exportId, manifestSha256: '0'.repeat(64), destination: { serverId: '0'.repeat(64), name: 'x'.repeat(400) }, workspaceId: 'x'.repeat(64), ...expectedReceipt(manifest), verifiedAt: Date.now() };
    if (Buffer.byteLength(JSON.stringify(receipt)) > RECEIPT_BYTES) block('too-large', 'It has too many branches to move at once. Delete or push some.');
    busy();

    if (this.deleted(s)) return;
    if (blockers.length) {
      this.dropStaging(wire.exportId);
      Object.assign(wire, { state: 'blocked', blockers });
      return this.save(s);
    }
    // Written once and served as these bytes: building it again would give open Sessions other ids.
    fs.writeFileSync(path.join(dir, 'manifest.json'), bytes, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'files.json'), JSON.stringify([...files]), { mode: 0o600 });
    Object.assign(wire, {
      state: 'ready',
      blockers: [],
      manifestSha256: await sha256File(path.join(dir, 'manifest.json')),
      manifestBytes: bytes.length,
      blobCount: blobs.length,
      estimate: estimateOf({ usage: capture.usage, blobs: blobs.reduce((n, b) => n + b.bytes, 0), manifest: bytes.length, objects: capture.objects, worktrees: capture.checkouts }),
    });
    this.save(s);
  }

  /** The Workspace's artifact and upload files: read in place, or a redacted copy of a text file that holds a secret. */
  private async files(workspaceId: string, artifacts: Set<string>, dir: string, files: Map<string, StagedFile>, block: (kind: MigrationBlocker['kind'], message: string, paths?: string[]) => void) {
    const blobs: MigrationBlob[] = [];
    const skipped = new Map<string, number>();
    const skip = (reason: string, n = 1) => skipped.set(reason, (skipped.get(reason) ?? 0) + n);
    const add = async (kind: 'artifact' | 'upload', base: string, rel: string) => {
      const file = path.join(base, rel);
      const st = fs.lstatSync(file);
      if (!st.isFile()) return skip('it is a link or a special file');
      if (!safeRelative(rel)) return skip('its name can’t be moved');
      if (st.size > LIMITS.blobBytes) return block('too-large', 'A file is too large to move.', [rel]);
      let clean: Buffer | null;
      let sha256: string;
      try {
        clean = redactedCopy(file, st.size);
        sha256 = await sha256File(file);
      } catch {
        return block('unreadable', 'A file can’t be read. Fix its permissions.', [rel]);
      }
      let staged: StagedFile = { file, bytes: st.size, mtimeMs: st.mtimeMs };
      if (clean) {
        skip('redacted: a secret in it was replaced');
        const copy = path.join(dir, 'redacted', String(blobs.length));
        fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
        fs.writeFileSync(copy, clean, { mode: 0o600 });
        staged = { file: copy, bytes: clean.length, mtimeMs: null };
        sha256 = await sha256File(copy);
      }
      files.set(sha256, staged);
      blobs.push({ sha256, bytes: staged.bytes, kind, path: rel });
    };
    const walk = async (kind: 'artifact' | 'upload', base: string, rel: string): Promise<void> => {
      for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const at = rel ? `${rel}/${e.name}` : e.name;
        // Folders of artifacts with no record, and half-written ones, are nobody's.
        if (kind === 'artifact' && !rel && !artifacts.has(e.name)) skip('no record refers to it');
        else if (e.isDirectory()) await walk(kind, base, at);
        else await add(kind, base, at);
      }
    };
    for (const [kind, base] of [['artifact', this.host.artifactsDir(workspaceId)], ['upload', this.host.uploadsDir(workspaceId)]] as const) {
      const st = fs.lstatSync(base, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) skip('it is a link or a special file');
      else if (st?.isDirectory()) await walk(kind, base, '');
    }
    const exclusions: MigrationExclusion[] = [...skipped].map(([reason, count]) => ({ what: 'Artifact and upload files', count, reason }));
    return { blobs, exclusions };
  }

  // ---- Serving ---------------------------------------------------------------------------------------------------

  private ready(id: string): Stored {
    const s = this.stored(id);
    if (s.wire.state !== 'ready' && s.wire.state !== 'moved') throw new MoveError(409, s.wire.error ?? 'This export isn’t ready.');
    return s;
  }

  manifestChunk(id: string, offset: number): Promise<Buffer> {
    const s = this.ready(id);
    return readChunk(path.join(this.dir(id), 'manifest.json'), s.wire.manifestBytes, offset);
  }

  private filesOf(id: string): Map<string, StagedFile> {
    return new Map(JSON.parse(fs.readFileSync(path.join(this.dir(id), 'files.json'), 'utf8')) as [string, StagedFile][]);
  }

  async blobChunk(id: string, sha256: string, offset: number): Promise<Buffer> {
    const s = this.ready(id);
    const f = this.filesOf(id).get(sha256);
    if (!f) throw new MoveError(404, 'There is no such file in this export.');
    const st = fs.lstatSync(f.file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size !== f.bytes || (f.mtimeMs !== null && st.mtimeMs !== f.mtimeMs)) {
      if (s.wire.state === 'ready') this.fail(s, 'A file of this project changed since it was scanned. Scan it again.');
      throw new MoveError(409, 'A file of this project changed since it was scanned. Scan it again.');
    }
    return readChunk(f.file, f.bytes, offset);
  }

  private fail(s: Stored, error: string) {
    s.wire.state = 'failed';
    s.wire.error = error;
    this.save(s);
  }

  // ---- Is it still what was scanned? -----------------------------------------------------------------------------

  /** What changed since the scan; empty when nothing did. */
  private async changes(s: Stored): Promise<string[]> {
    const names = this.host.busy(s.wire.workspaceId);
    if (names.length) return [`an agent is working: ${names.slice(0, 3).join(', ')}`];
    if (!s.root || !fs.existsSync(s.root)) return ['its folder is gone'];
    const m = this.manifest(s.wire.exportId);
    const work = path.join(this.dir(s.wire.exportId), 'tmp');
    const list = changedSince(m.git, await sourceState(s.root, work), this.host.placesOf(s.root));
    for (const [, f] of this.filesOf(s.wire.exportId)) {
      const st = fs.lstatSync(f.file, { throwIfNoEntry: false });
      if (!st || st.size !== f.bytes || (f.mtimeMs !== null && st.mtimeMs !== f.mtimeMs)) list.push('an artifact or upload file changed');
    }
    // An agent may have started while the files were read.
    if (this.host.busy(s.wire.workspaceId).length) list.push('an agent is working');
    return [...new Set(list)];
  }

  private manifest(id: string): MigrationManifest {
    return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'manifest.json'), 'utf8')) as MigrationManifest;
  }

  async recheck(id: string): Promise<MigrationExport> {
    const s = this.stored(id);
    if (s.wire.state !== 'ready') return s.wire;
    const changed = await this.changes(s);
    if (changed.length && s.wire.state === 'ready') this.fail(s, CHANGED);
    return s.wire;
  }

  async receive(id: string, input: unknown): Promise<MigrationExport> {
    const s = this.stored(id);
    const r = input as MigrationReceipt;
    const refuse = (why: string): never => {
      throw new MoveError(409, `${this.host.server().name} can’t finish the move: ${why}. Nothing was archived on ${this.host.server().name}.`);
    };
    if (!r || typeof r !== 'object' || typeof r.destination?.serverId !== 'string' || !r.destination.serverId || typeof r.destination.name !== 'string' || typeof r.workspaceId !== 'string' || !Number.isFinite(r.verifiedAt)) throw new MoveError(400, 'That isn’t a receipt.');
    const receipt: MigrationReceipt = { exportId: r.exportId, manifestSha256: r.manifestSha256, destination: { serverId: r.destination.serverId, name: r.destination.name.slice(0, 400) }, workspaceId: r.workspaceId, counts: r.counts, blobs: r.blobs, heads: r.heads, verifiedAt: r.verifiedAt };
    if (s.wire.state === 'moved') return canonical(s.wire.receipt) === canonical(receipt) ? s.wire : refuse('this project already moved with another one');
    if (s.wire.state !== 'ready') refuse(s.wire.error ?? 'the export isn’t ready');
    if (receipt.exportId !== id || receipt.manifestSha256 !== s.wire.manifestSha256) refuse('it is for another scan of this project');
    if (receipt.destination.serverId === this.host.server().id) refuse('it comes from this same machine');
    const want = expectedReceipt(this.manifest(id));
    if (canonical(receipt.counts ?? null) !== canonical(want.counts)) refuse('the records there are not what was sent');
    if (receipt.blobs !== want.blobs) refuse('the files there are not what was sent');
    if (canonical(receipt.heads ?? null) !== canonical(want.heads)) refuse('the branches, stashes or uncommitted work there are not what was sent');
    const changed = await this.changes(s);
    if (changed.length) refuse(`this project changed since it was scanned (${changed.slice(0, 5).join('; ')})`);
    if ((s.wire.state as string) !== 'ready') return this.receive(id, input);
    // Archived first: a crash between the two leaves an export that takes the same receipt again.
    this.host.archive(s.wire.workspaceId, this.manifest(id).ids.orchestrators);
    s.wire.state = 'moved';
    s.wire.receipt = receipt;
    this.save(s);
    return s.wire;
  }

  /** Drops the staged files. A ready one can't be served after that, so it has to be scanned again. */
  remove(id: string): MigrationExport {
    const s = this.stored(id);
    if (s.wire.state === 'moved') throw new MoveError(409, 'This project has moved; its export is kept.');
    if (s.wire.state === 'ready' || s.wire.state === 'scanning') this.fail(s, 'Its staged files were removed. Scan it again.');
    this.dropStaging(id);
    return s.wire;
  }
}

/** A long list of exclusions as a shorter one with the same total. */
function cap(list: MigrationExclusion[]): MigrationExclusion[] {
  const max = LIMITS.exclusions - 1;
  if (list.length <= max) return list;
  const rest = list.slice(max);
  return [...list.slice(0, max), { what: 'other paths', count: rest.reduce((n, e) => n + e.count, 0), reason: 'too many to list' }];
}

/** Redacted contents when the file is text holding a secret, else null (it moves as it is). */
function redactedCopy(file: string, size: number): Buffer | null {
  if (size > 32 * 1024 * 1024) return null;
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8192).includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
  const clean = redact(text);
  return clean === text ? null : Buffer.from(clean);
}

/** At most 4 MB from `offset`; 416 at or past the end. */
export async function readChunk(file: string, size: number, offset: number): Promise<Buffer> {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new MoveError(400, 'offset must be a whole number.');
  if (offset >= size) throw new MoveError(416, 'That is past the end.');
  const want = Math.min(CHUNK_BYTES, size - offset);
  // Not followed if it became a link since it was checked.
  const fd = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fd.read(buf, got, want - got, offset + got);
      if (!bytesRead) throw new MoveError(409, 'A file of this project changed since it was scanned. Scan it again.');
      got += bytesRead;
    }
    return buf;
  } finally {
    await fd.close();
  }
}
