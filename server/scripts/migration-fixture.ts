/**
 * Two machines for the migration fault matrix (src/machine-move/two-servers.test.ts, faults.test.ts) and the end-to-end
 * proof (scripts/migration-e2e.ts): each a child process (`migration-fixture-host.ts`) with its own database, data folder
 * and fake home, on a loopback port the OS chose, and a `Relay` that moves a project between them the way the Mac does.
 *
 * Nothing here uses port 4848, `~/.shephrd`, the user's herdr, GitHub login, git config or the network: a child's
 * environment is built from a short allowlist, GitHub is a local bare repository reached through `url.<path>.insteadOf`
 * in the source's fake-home git config and through an `ssh` stub that serves those repositories locally on the destination,
 * any https proxy points at a closed loopback port, and `gh` on the child's PATH is a stub that records the call and fails.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MigrationExport, MigrationJob, MigrationJobRequest, MigrationManifest, MigrationUpload } from '@shephrd/shared';
import type { FixtureState } from './migration-fixture-host.ts';

const HOST = path.join(import.meta.dirname, 'migration-fixture-host.ts');
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** Realpath'd: on macOS the temp folder is a symlink, and a move compares real paths. */
export const tmp = (name: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `shephrd-mm-${name}-`)));
  made.add(dir);
  return dir;
};
/** Every folder `tmp` made, deleted when the last of the `pairs` still up has stopped (two-servers.test.ts has two at once). */
const made = new Set<string>();
let pairs = 0;

const ID = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' };
/** The parent's own git: no user config, no network. */
const parentEnv = () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: os.tmpdir(), LANG: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file', ...ID });
export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'commit.gpgsign=false', ...args], { env: parentEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const write = (file: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
export const commit = (root: string, file: string, text: string) => {
  write(path.join(root, file), text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', `change ${file}`);
  return git(root, 'rev-parse', 'HEAD');
};

/** A local bare repository standing for `github.com/<owner>/<repo>`, with a first commit on main. */
export function bareRepo(owner: string, repo: string): string {
  const dir = path.join(tmp('remote'), `${repo}.git`);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '--bare', '-b', 'main', '.');
  const seed = tmp('seed');
  git(seed, 'init', '-q', '-b', 'main', '.');
  write(path.join(seed, '.gitignore'), 'node_modules/\ndist/\n.env\n');
  write(path.join(seed, 'README.md'), `# ${owner}/${repo}\n`);
  commit(seed, 'src/a.txt', 'a\n');
  git(seed, 'push', '-q', dir, 'main');
  return dir;
}

export interface MachineOptions {
  name: string;
  serverId: string;
  /** Workspace id a new checkout opens as (destination). */
  openAs?: string;
}

const STUB = (log: string, code: number) => `#!/bin/sh\necho "$0 $*" >> '${log}'\nexit ${code}\n`;
/**
 * `ssh` on a child's PATH: GitHub for `git@github.com:<owner>/<repo>` fetches, served from the bare repositories listed in
 * `map` by a local `git-upload-pack`. Any other host or command fails. Every call is recorded.
 */
const SSH = (log: string, map: string) => `#!/bin/sh
echo "ssh $*" >> '${log}'
eval "cmd=\\\${$#}"
n=$(($# - 1)); eval "host=\\\${$n}"
case "$host" in *github.com) ;; *) exit 255 ;; esac
case "$cmd" in "git-upload-pack "*) ;; *) exit 255 ;; esac
repo=$(printf '%s' "$cmd" | sed -e "s/^git-upload-pack '*//" -e "s/'*$//" -e 's#^/##' -e 's#\\.git$##' | tr 'A-Z' 'a-z')
bare=$(awk -F '\\t' -v r="$repo" '$1 == r { print $2; exit }' '${map}')
[ -n "$bare" ] || exit 255
exec git-upload-pack "$bare"
`;

/** One server process and its folders. Survives its own restart: same data folder and home, a new port. */
export class Machine {
  readonly base: string;
  readonly home: string;
  readonly code: string;
  readonly dataDir: string;
  readonly calls: string;
  port = 0;
  ports: number[] = [];
  proc: ChildProcess | null = null;
  readonly log: string[] = [];
  readonly o: MachineOptions;
  /** The other machine: GitHub (the bare repositories) is the same for both. */
  peers: Machine[] = [];

  constructor(o: MachineOptions) {
    this.o = o;
    this.base = tmp(o.name);
    this.home = path.join(this.base, 'home');
    this.code = path.join(this.home, 'code');
    this.dataDir = path.join(this.home, '.shephrd');
    this.calls = path.join(this.base, 'stub-calls.log');
    fs.mkdirSync(this.code, { recursive: true });
    fs.mkdirSync(this.dataDir);
    const bin = path.join(this.base, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), STUB(this.calls, 1), { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'ssh'), SSH(this.calls, path.join(this.base, 'github.map')), { mode: 0o755 });
    fs.writeFileSync(path.join(this.base, 'github.map'), '');
    // Only the fixture's remotes, and only on disk: every other protocol is refused.
    fs.writeFileSync(path.join(this.home, '.gitconfig'), '[protocol]\n\tallow = never\n[protocol "file"]\n\tallow = always\n[user]\n\tname = T\n\temail = t@t\n[commit]\n\tgpgsign = false\n');
    const state: FixtureState = {
      serverId: o.serverId, name: o.name, home: this.home, code: this.code, remotes: {}, workspaces: [], freeBytes: 1e12, login: 'signed-in', busy: {}, live: {}, playbook: {},
      cloneDelayMs: 0, openAs: o.openAs ?? `${o.name}-ws`, cloned: [], assist: { start: false, status: null, briefs: [], prompts: [] },
    };
    fs.writeFileSync(path.join(this.dataDir, 'fixture.json'), JSON.stringify(state, null, 2));
  }

  /** The child's whole environment: nothing of the parent's but PATH, TMPDIR and LANG. */
  env(): Record<string, string> {
    const closed = 'http://127.0.0.1:9';
    return {
      PATH: `${path.join(this.base, 'bin')}:${process.env.PATH ?? '/usr/bin:/bin'}`, TMPDIR: os.tmpdir(), LANG: process.env.LANG ?? 'C',
      HOME: this.home, SHEPHRD_DATA_DIR: this.dataDir, SHEPHRD_PORT: '1', SHEPHRD_HERDR_AUTOSTART: '0', HERDR_SOCKET_PATH: path.join(this.base, 'no-herdr.sock'),
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file:ssh',
      https_proxy: closed, HTTPS_PROXY: closed, http_proxy: closed, HTTP_PROXY: closed, ALL_PROXY: closed, NO_PROXY: '',
    };
  }

  /** Tells the fixture git (and the source's own git config) that `github.com/<full>` in any of these spellings is `bare`. */
  addRemote(full: string, bare: string, spellings: string[]) {
    for (const s of spellings) fs.appendFileSync(path.join(this.home, '.gitconfig'), `[url "${bare}"]\n\tinsteadOf = ${s}\n`);
    for (const m of [this, ...this.peers]) fs.appendFileSync(path.join(m.base, 'github.map'), `${full.toLowerCase()}\t${bare}\n`);
    for (const p of this.peers) p.state({ remotes: { ...p.read().remotes, [full]: bare } });
    return this.state({ remotes: { ...this.read().remotes, [full]: bare } });
  }

  read(): FixtureState {
    return JSON.parse(fs.readFileSync(path.join(this.dataDir, 'fixture.json'), 'utf8')) as FixtureState;
  }

  /** Edits the fixture state on disk (works with the process down too). */
  state(patch: Partial<FixtureState>): FixtureState {
    const s = { ...this.read(), ...patch };
    fs.writeFileSync(path.join(this.dataDir, 'fixture.json'), JSON.stringify(s, null, 2));
    return s;
  }

  async start(): Promise<number> {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', HOST], { env: this.env(), stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(HOST) });
    this.proc = p;
    p.stderr!.on('data', (d) => this.log.push(String(d)));
    this.port = await new Promise<number>((resolve, reject) => {
      let out = '';
      p.stdout!.on('data', (d) => {
        out += String(d);
        const m = /PORT (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      p.on('exit', (code) => reject(new Error(`${this.o.name} exited ${code}: ${this.log.join('').slice(-2000)}`)));
    });
    if (this.port === 4848) throw new Error('port 4848');
    this.ports.push(this.port);
    return this.port;
  }

  /** SIGKILL by default: a crash, not a clean stop. */
  async kill(signal: NodeJS.Signals = 'SIGKILL') {
    const p = this.proc;
    if (!p || p.exitCode !== null || p.signalCode !== null) return;
    const gone = new Promise((r) => p.once('exit', r));
    p.kill(signal);
    await gone;
    this.proc = null;
  }

  async restart(): Promise<number> {
    await this.kill();
    return this.start();
  }

  /** Local git config that makes a destination checkout fetch `https://github.com/...` through the `ssh` stub. */
  static viaStub(root: string) {
    git(root, 'config', 'url.git@github.com:.insteadOf', 'https://github.com/');
  }

  stubCalls(): string[] {
    return fs.existsSync(this.calls) ? fs.readFileSync(this.calls, 'utf8').split('\n').filter(Boolean) : [];
  }

  /** One request to this machine, as the Mac sends it: loopback Host, no Origin, `X-Shephrd: 1` on every write. */
  async call(method: string, at: string, body?: Buffer | object, headers: Record<string, string> = {}): Promise<{ status: number; bytes: Buffer; json: any }> {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(`http://127.0.0.1:${this.port}${at}`, {
      method,
      headers: { ...(method === 'GET' || method === 'HEAD' ? {} : { 'X-Shephrd': '1' }), ...(body === undefined ? {} : { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' }), ...headers },
      body: body === undefined ? undefined : raw ? new Uint8Array(body) : JSON.stringify(body),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    let json: any = null;
    try {
      json = JSON.parse(bytes.toString());
    } catch {}
    return { status: res.status, bytes, json };
  }

  async api(method: string, at: string, body?: Buffer | object) {
    return this.call(method, `/api/migration${at}`, body);
  }

  async sql<T = Record<string, unknown>>(sql: string, ...args: (string | number)[]): Promise<T[]> {
    const r = await this.call('POST', '/fixture/sql', { sql, args });
    if (r.status !== 200) throw new Error(`sql ${r.status}: ${r.bytes}`);
    return r.json as T[];
  }

  async idle() {
    await this.call('POST', '/fixture/idle', {});
  }

  /** The child's stderr and every file under its data folder, for the secrets row. */
  everything(): string {
    const parts: string[] = [this.log.join('')];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const at = path.join(dir, e.name);
        if (e.isDirectory()) walk(at);
        else if (e.isFile()) parts.push(fs.readFileSync(at).toString('latin1'));
      }
    };
    walk(this.dataDir);
    return parts.join('\n');
  }
}

/** A source checkout of `github.com/<owner>/<repo>` on `m`, with `origin` spelled `spelling`, in Workspace `ws`. */
export function checkout(m: Machine, o: { owner: string; repo: string; ws: string; spelling?: string; folder?: string; bare?: string }): { root: string; bare: string } {
  const full = `${o.owner}/${o.repo}`;
  const spelling = o.spelling ?? `https://github.com/${full}.git`;
  const bare = o.bare ?? bareRepo(o.owner, o.repo);
  const root = path.join(m.code, o.folder ?? o.repo);
  // Fetched from the bare repo first, so refs/remotes/origin/* exist; only then is origin spelled as GitHub.
  git(m.code, 'clone', '-q', bare, root);
  git(root, 'remote', 'set-url', 'origin', spelling);
  m.addRemote(full, bare, [spelling]);
  m.state({ workspaces: [...m.read().workspaces.filter((w) => w.id !== o.ws), { id: o.ws, name: path.basename(root), root }] });
  return { root, bare };
}

/** Everything about a repository a move must not change on the source. */
export function gitState(root: string): string {
  const index = fs.readFileSync(path.join(git(root, 'rev-parse', '--absolute-git-dir'), 'index'));
  return [
    git(root, 'for-each-ref', '--format=%(objectname) %(refname)'),
    git(root, 'status', '--porcelain=v2', '--branch', '--untracked-files=all'),
    git(root, 'stash', 'list', '--format=%H %gs'),
    git(root, 'worktree', 'list', '--porcelain'),
    sha256(index),
  ].join('\n--\n');
}

export interface RelayOptions {
  /** Piece size the relay PUTs (default 1 MB, so one blob just over a chunk is two pieces or more). */
  piece?: number;
  /** Stops (throws `RelayStopped`) once this many bytes were PUT. */
  stopAfterBytes?: number;
}

export class RelayStopped extends Error {}

/** The Mac's part: reads from the source, writes to the destination, remembers nothing it doesn't read back from them. */
export class Relay {
  sent = 0;
  read = 0;
  /** Every (file, offset) it PUT. */
  puts: { file: string; offset: number; bytes: number }[] = [];
  readonly src: Machine;
  readonly dst: Machine;
  readonly o: RelayOptions;

  constructor(src: Machine, dst: Machine, o: RelayOptions = {}) {
    this.src = src;
    this.dst = dst;
    this.o = o;
  }

  async exportOf(ws: string): Promise<MigrationExport> {
    const r = await this.src.api('POST', '/exports', { workspaceIds: [ws] });
    if (r.status !== 202) throw new Error(`export ${r.status} ${r.bytes}`);
    const id = (r.json as MigrationExport[])[0]!.exportId;
    for (let i = 0; i < 600; i++) {
      const e = (await this.src.api('GET', `/exports/${id}`)).json as MigrationExport;
      if (e.state !== 'scanning') return e;
      await sleep(50);
    }
    throw new Error('scan never ended');
  }

  static request(e: MigrationExport): MigrationJobRequest {
    return { exportId: e.exportId, manifestSha256: e.manifestSha256!, manifestBytes: e.manifestBytes, repo: e.repo!, name: e.name, estimate: e.estimate! };
  }

  async job(e: MigrationExport, request = Relay.request(e)): Promise<{ status: number; job: MigrationJob; json: any }> {
    const r = await this.dst.api('POST', '/jobs', request);
    return { status: r.status, job: r.json as MigrationJob, json: r.json };
  }

  /** Every byte of a file from the source, by offset. */
  async fetchAll(at: string, bytes: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    for (let got = 0; got < bytes; ) {
      const r = await this.src.call('GET', `/api/migration${at}?offset=${got}`);
      if (r.status !== 200) throw new Error(`GET ${at} ${r.status} ${r.bytes}`);
      parts.push(r.bytes);
      got += r.bytes.length;
      this.read += r.bytes.length;
    }
    return Buffer.concat(parts);
  }

  /** Sends one file from where the destination says it stands (a wrong-offset 409 tells it), in pieces. */
  async put(at: string, bytes: Buffer): Promise<MigrationUpload> {
    const piece = this.o.piece ?? 1024 * 1024;
    let offset = 0;
    for (;;) {
      const chunk = bytes.subarray(offset, offset + piece);
      if (this.o.stopAfterBytes !== undefined && this.sent + chunk.length > this.o.stopAfterBytes) throw new RelayStopped(`stopped after ${this.sent} bytes`);
      const r = await this.dst.call('PUT', `/api/migration${at}?offset=${offset}`, chunk);
      if (r.status === 409 && typeof r.json?.stored === 'number') {
        if (r.json.complete) return r.json as MigrationUpload;
        if (r.json.stored === offset) throw new Error(`PUT ${at} 409 ${r.json.error}`);
        offset = r.json.stored;
        continue;
      }
      if (r.status !== 200) throw new Error(`PUT ${at} ${r.status} ${r.bytes}`);
      this.sent += chunk.length;
      this.puts.push({ file: at, offset, bytes: chunk.length });
      const u = r.json as MigrationUpload;
      if (u.complete) return u;
      offset = u.stored;
    }
  }

  /** The manifest and every file the job hasn't got. Returns the manifest as served. */
  async transfer(e: MigrationExport, jobId: string): Promise<{ manifest: MigrationManifest; bytes: Buffer }> {
    const bytes = await this.fetchAll(`/exports/${e.exportId}/manifest`, e.manifestBytes);
    await this.put(`/jobs/${jobId}/manifest`, bytes);
    const manifest = JSON.parse(bytes.toString('utf8')) as MigrationManifest;
    for (const b of new Map(manifest.blobs.map((x) => [x.sha256, x])).values()) {
      const job = (await this.dst.api('GET', `/jobs/${jobId}`)).json as MigrationJob;
      if (job.state !== 'waiting' || job.blobsStored.includes(b.sha256)) continue;
      await this.put(`/jobs/${jobId}/blobs/${b.sha256}`, await this.fetchAll(`/exports/${e.exportId}/blobs/${b.sha256}`, b.bytes));
    }
    return { manifest, bytes };
  }

  async waitJob(id: string, until: (j: MigrationJob) => boolean = settled, ms = 60_000): Promise<MigrationJob> {
    const end = Date.now() + ms;
    for (;;) {
      const j = (await this.dst.api('GET', `/jobs/${id}`)).json as MigrationJob;
      if (until(j)) return j;
      if (Date.now() > end) throw new Error(`job ${id} stuck: ${JSON.stringify({ state: j.state, step: j.step, problem: j.problem })}`);
      await sleep(30);
    }
  }

  /** recheck → start → follow. */
  async run(e: MigrationExport, jobId: string): Promise<MigrationJob> {
    const re = await this.src.api('POST', `/exports/${e.exportId}/recheck`, {});
    if ((re.json as MigrationExport).state !== 'ready') throw new Error(`recheck: ${JSON.stringify(re.json)}`);
    const s = await this.dst.api('POST', `/jobs/${jobId}/start`, {});
    if (s.status !== 200) throw new Error(`start ${s.status} ${s.bytes}`);
    return this.waitJob(jobId);
  }

  async receipt(e: MigrationExport, job: MigrationJob) {
    return this.src.api('POST', `/exports/${e.exportId}/receipt`, job.receipt!);
  }

  /** The whole move, as the Mac makes it. */
  async move(ws: string): Promise<{ e: MigrationExport; job: MigrationJob; manifest: MigrationManifest; manifestBytes: Buffer; receipt: { status: number; json: any } }> {
    const e = await this.exportOf(ws);
    if (e.state !== 'ready') throw new Error(`export ${e.state}: ${e.error} ${JSON.stringify(e.blockers)}`);
    const { job } = await this.job(e);
    const { manifest, bytes } = await this.transfer(e, job.id);
    const done = await this.run(e, job.id);
    if (done.state !== 'done') return { e, job: done, manifest, manifestBytes: bytes, receipt: { status: 0, json: null } };
    const r = await this.receipt(e, done);
    return { e, job: done, manifest, manifestBytes: bytes, receipt: { status: r.status, json: r.json } };
  }
}

const settled = (j: MigrationJob) => j.state !== 'running';

/** Starts both machines; `stop` kills them, then the fixture's folders go (also on exit, so a failed test leaves nothing). */
export async function pair(names = { src: 'old-mac', dst: 'box' }): Promise<{ src: Machine; dst: Machine; stop: () => Promise<void> }> {
  const src = new Machine({ name: names.src, serverId: 'src-server-id' });
  const dst = new Machine({ name: names.dst, serverId: 'dst-server-id', openAs: 'wDest' });
  src.peers = [dst];
  dst.peers = [src];
  pairs++;
  let up = true;
  const clean = () => {
    if (!up) return;
    up = false;
    if (--pairs) return;
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    made.clear();
  };
  const stop = async () => {
    await src.kill();
    await dst.kill();
    clean();
  };
  process.once('exit', () => {
    for (const m of [src, dst]) m.proc?.kill('SIGKILL');
    clean();
  });
  await Promise.all([src.start(), dst.start()]);
  return { src, dst, stop };
}

/** A small project for one row: an unpushed commit, a dirty file, seeded records and uploads of these sizes. */
export async function smallProject(m: Machine, o: { owner?: string; repo: string; ws: string; uploads?: number[]; spelling?: string; folder?: string; bare?: string; branch?: string }) {
  const { root, bare } = checkout(m, { owner: o.owner ?? 'acme', repo: o.repo, ws: o.ws, spelling: o.spelling, folder: o.folder, bare: o.bare });
  git(root, 'checkout', '-q', '-b', o.branch ?? 'work');
  const head = commit(root, `src/${o.ws}.txt`, `unpushed in ${o.ws}\n`);
  write(path.join(root, 'README.md'), `dirty in ${o.ws}\n`);
  for (const [n, bytes] of (o.uploads ?? []).entries()) write(path.join(m.dataDir, 'uploads', o.ws, `${String(n).repeat(16)}.bin`), Buffer.alloc(bytes, n + 1));
  await m.call('POST', '/fixture/seed', { ws: o.ws, tab: `${o.ws}:tA`, token: 'none' });
  return { root, bare, head };
}

/** Every row of a Workspace on a machine, as `table:id` keys. */
export async function rowKeys(m: Machine, ws: string): Promise<string[]> {
  const rows = await m.sql<{ k: string }>(
    `SELECT 'requests:' || id AS k FROM requests WHERE workspace_id = ?1 UNION ALL SELECT 'plans:' || orchestrator_id FROM plans WHERE workspace_id = ?1 UNION ALL SELECT 'items:' || orchestrator_id FROM list_items WHERE workspace_id = ?1 UNION ALL SELECT 'memory:' || id FROM memory_meta WHERE workspace_id = ?1 UNION ALL SELECT 'reminders:' || id FROM reminders WHERE workspace_id = ?1 UNION ALL SELECT 'sessions:' || id FROM closed_sessions WHERE workspace_id = ?1`,
    ws,
  );
  return rows.map((r) => r.k).sort();
}
