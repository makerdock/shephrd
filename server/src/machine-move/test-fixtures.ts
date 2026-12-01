import './test-data-dir.ts';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MigrationJobRequest, MigrationManifest, RequestRecord } from '@shephrd/shared';
import '../artifacts/store.ts';
import { db } from '../store/db.ts';
import { archiveItem } from '../store/list-items.ts';
import { readPlan, savePlan } from '../store/plans.ts';
import { newRequest, saveRequest } from '../workspace-agent/ledger.ts';
import { checkoutOf, type CheckoutDeps } from './checkout.ts';
import { Exports, type ExportHost } from './exports.ts';
import { git } from './git.ts';
import { Jobs, type JobHost } from './jobs.ts';
import type { LiveSession, Places } from './records.ts';

/** Two machines in one process: temp folders, a local bare repository as GitHub, one database with two Workspaces. */

db.exec(`CREATE TABLE IF NOT EXISTS closed_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, closed_at INTEGER NOT NULL, reopened_at INTEGER, json TEXT NOT NULL, reopened_as TEXT)`);

export const tmp = (name: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `shephrd-${name}-`)));
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
export const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
export const commit = (root: string, file: string, text: string) => {
  write(path.join(root, file), text);
  sh(root, 'add', '-A');
  sh(root, 'commit', '-q', '-m', `change ${file}`);
  return sh(root, 'rev-parse', 'HEAD');
};

export const REPO = { key: 'github.com/org/app', owner: 'org', repo: 'app' };
export const isRepo = async (root: string) => (/app\.git$/.test((await git(root, ['remote', 'get-url', 'origin'])).out.trim()) ? REPO : null);

/** A bare remote, and a machine with one checkout of it. */
export function machine(remote: string, name: string) {
  const home = path.join(tmp(name), 'home');
  const code = path.join(home, 'code');
  fs.mkdirSync(code, { recursive: true });
  const dataDir = path.join(home, '.shephrd');
  fs.mkdirSync(dataDir);
  const placesOf = (root: string | null): Places => ({ root, worktrees: root ? path.join(dataDir, 'worktrees', path.basename(root)) : null, home });
  return { name, home, code, dataDir, remote, placesOf, root: path.join(code, 'app'), artifactsDir: (ws: string) => path.join(dataDir, 'artifacts', ws), uploadsDir: (ws: string) => path.join(dataDir, 'uploads', ws) };
}
export type Machine = ReturnType<typeof machine>;

export function remoteRepo(): string {
  const dir = path.join(tmp('remote'), 'app.git');
  fs.mkdirSync(dir);
  sh(dir, 'init', '-q', '--bare', '-b', 'main', '.');
  const seed = tmp('seed');
  sh(seed, 'init', '-q', '-b', 'main', '.');
  write(path.join(seed, '.gitignore'), 'ignored/\n*.log\n');
  write(path.join(seed, 'kept.txt'), 'one\n');
  write(path.join(seed, 'gone.txt'), 'to delete\n');
  commit(seed, 'src/a.txt', 'a\n');
  sh(seed, 'push', '-q', dir, 'main');
  return dir;
}

export const cloneTo = (m: Machine, root = m.root) => {
  execFileSync('git', ['clone', '-q', m.remote, root], { env: ENV });
  return root;
};

/** Unpushed commits, staged, unstaged, deleted and untracked files, three stashes, a dirty Session worktree, a detached one. */
export function messySource(m: Machine) {
  const root = cloneTo(m);
  sh(root, 'branch', 'pushed-one');
  sh(root, 'push', '-q', 'origin', 'pushed-one');
  for (const n of [1, 2, 3]) {
    write(path.join(root, 'kept.txt'), `stash ${n}\n`);
    if (n === 2) write(path.join(root, 'stash-untracked.txt'), 'u\n');
    sh(root, 'stash', 'push', '-q', ...(n === 2 ? ['-u'] : []), '-m', `parked ${n}`);
  }
  sh(root, 'checkout', '-q', '-b', 'work');
  commit(root, 'src/unpushed.txt', 'unpushed\n');
  write(path.join(root, 'kept.txt'), 'two\n');
  write(path.join(root, 'staged.txt'), 'staged\n');
  sh(root, 'add', 'staged.txt');
  fs.rmSync(path.join(root, 'gone.txt'));
  write(path.join(root, 'new dir/ünïcode file.txt'), 'untracked\n');
  write(path.join(root, 'ignored/x'), 'i\n');
  write(path.join(root, 'node_modules/dep/index.js'), 'd\n');
  const wt = path.join(m.dataDir, 'worktrees', 'app', 'feat-x');
  sh(root, 'worktree', 'add', '-q', '-b', 'feat/x', wt, 'main');
  commit(wt, 'x.txt', 'x\n');
  write(path.join(wt, 'draft.txt'), 'draft\n');
  const detached = path.join(m.home, 'elsewhere', 'app-d');
  sh(root, 'worktree', 'add', '-q', '--detach', detached, 'main');
  commit(detached, 'd.txt', 'd\n');
  write(path.join(detached, 'd.txt'), 'dirty\n');
  return { root, wt, detached };
}

/** Everything in a repository a capture might touch, as one string. */
export function fingerprint(root: string, trees: string[] = []): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) walk(at);
      else if (e.isFile()) files.push(`${at} ${createHash('sha256').update(fs.readFileSync(at)).digest('hex')}`);
    }
  };
  for (const t of [root, ...trees]) walk(t);
  return files.sort().join('\n');
}

export function rows(ws: string, tab = `${ws}:tA`): { request: RequestRecord; artifact: string } {
  const request = newRequest(ws, `Do it in ${ws}`, null);
  request.sessions = [{ orchestratorId: tab, paneId: `${ws}:pA`, label: 'A' }];
  saveRequest(request);
  savePlan(readPlan({ title: 'The plan', waves: [{ todos: [{ title: 'one' }] }] }, { orchestratorId: tab, workspaceId: ws }, null));
  archiveItem(`${ws}:tOld`, ws);
  return { request, artifact: `art-${randomBytes(6).toString('hex')}` };
}

export interface SourceOptions {
  ws: string;
  live?: LiveSession[];
  busy?: () => string[];
  serverId?: string;
}

export function sourceHost(m: Machine, o: SourceOptions): ExportHost & { archived: string[] } {
  const archived: string[] = [];
  return {
    archived, dataDir: m.dataDir, server: () => ({ id: o.serverId ?? 'src-server', name: 'Old Mac' }), open: () => [{ id: o.ws, name: 'app', root: m.root }], placesOf: m.placesOf,
    identity: isRepo, live: () => o.live ?? [], busy: o.busy ?? (() => []),
    handoff: async (s) => ({ name: s.name, plan: null, request: null, content: { mode: 'terminal', text: `last words, token ghp_${'a1B2'.repeat(9)} in ${m.root}` }, decisions: [{ question: 'Ship?', answer: 'yes' }] }),
    playbookOverride: () => '## Rules\n- one', artifactsDir: m.artifactsDir, uploadsDir: m.uploadsDir,
    archive: (_w, ids) => void archived.push(...ids), freeBytes: async () => 1e12,
  };
}

export interface DestOptions {
  ws: string;
  free?: () => number;
  serverId?: string;
  candidates?: () => string[];
  login?: CheckoutDeps['login'];
  clone?: CheckoutDeps['clone'];
  startAssist?: JobHost['startAssist'];
  assistStatus?: JobHost['assistStatus'];
  promptAssist?: JobHost['promptAssist'];
}

export const localClone = (m: Machine): NonNullable<CheckoutDeps['clone']> => async (_url, parent, opts, _signal, made) => {
  const dir = path.join(parent, opts.folder!);
  fs.mkdirSync(dir);
  made();
  return cloneTo(m, dir);
};

export function destHost(m: Machine, o: DestOptions): JobHost & { playbook: string[] } {
  const playbook: string[] = [];
  const origin = async (dir: string) => (fs.existsSync(path.join(dir, '.git', 'index')) && (await isRepo(dir)) ? 'org/app' : null);
  return {
    playbook, dataDir: m.dataDir, server: () => ({ id: o.serverId ?? 'dst-server', name: 'Box' }), placesOf: m.placesOf,
    storage: async () => ({ path: m.dataDir, freeBytes: o.free?.() ?? 1e12, totalBytes: 2e12 }), artifactsDir: m.artifactsDir, uploadsDir: m.uploadsDir,
    addPlaybook: (_ws, t) => (playbook.length ? false : !!playbook.push(t)),
    checkout: (repo, x) => checkoutOf({ candidates: o.candidates ?? (() => []), identity: isRepo, codeDir: () => m.code, login: o.login ?? (async () => 'signed-in'), url: async () => 'unused', gh: () => null, clone: o.clone ?? localClone(m), origin }, repo, x),
    openWorkspace: async () => o.ws, startAssist: o.startAssist ?? null, promptAssist: o.promptAssist ?? (async () => {}), assistStatus: o.assistStatus ?? (() => null), assistPollMs: 5,
  };
}

/** Scans one Workspace to the end. */
export async function scan(exportsHere: Exports, ws: string) {
  exportsHere.start([ws]);
  await exportsHere.idle();
  return exportsHere.list().find((e) => e.workspaceId === ws)!;
}

export const requestOf = (e: ReturnType<Exports['get']>): MigrationJobRequest => ({ exportId: e.exportId, manifestSha256: e.manifestSha256!, manifestBytes: e.manifestBytes, repo: e.repo!, name: e.name, estimate: e.estimate! });

/** What the Mac does: everything the job doesn't have yet, in chunks. */
export async function relay(from: Exports, to: Jobs, exportId: string, jobId: string): Promise<MigrationManifest> {
  const e = from.get(exportId);
  const parts: Buffer[] = [];
  for (let at = 0; at < e.manifestBytes; ) {
    const c = await from.manifestChunk(exportId, at);
    parts.push(c);
    at += c.length;
  }
  const bytes = Buffer.concat(parts);
  const m = JSON.parse(bytes.toString('utf8')) as MigrationManifest;
  for (let at = 0; at < bytes.length && to.get(jobId).state === 'waiting'; at += 100_000) await to.putManifest(jobId, at, bytes.subarray(at, at + 100_000)).catch((err: { upload?: { complete: boolean } }) => {
    if (!err.upload?.complete) throw err;
  });
  for (const b of new Map(m.blobs.map((x) => [x.sha256, x])).values()) {
    if (to.get(jobId).state !== 'waiting' || to.get(jobId).blobsStored.includes(b.sha256)) continue;
    for (let at = 0; at < b.bytes; ) {
      const c = await from.blobChunk(exportId, b.sha256, at);
      await to.putBlob(jobId, b.sha256, at, c);
      at += c.length;
    }
  }
  return m;
}

/** Scan, relay and run to wherever it ends. */
export async function moveAll(from: Exports, to: Jobs, ws: string) {
  const e = await scan(from, ws);
  if (e.state !== 'ready') throw new Error(`not ready: ${e.state} ${e.error} ${JSON.stringify(e.blockers)}`);
  const job = await to.create(requestOf(e));
  const manifest = await relay(from, to, e.exportId, job.id);
  if (to.get(job.id).state === 'waiting') await to.start(job.id);
  await to.idle();
  return { e, job: to.get(job.id), manifest };
}
