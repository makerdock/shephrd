/**
 * One "machine" of the two-server migration fixture (scripts/migration-fixture.ts starts two of these). It is a child
 * process with its own database, data folder and fake home, serving the real migration routes behind the real localhost
 * guard and the API's own parsers and response redaction, in the order `http/routes.ts` mounts them. It never starts the
 * fleet, herdr, the LAN listener or anything else `src/index.ts` starts, and never listens on 4848.
 *
 * Not `machine-move/test-fixtures.ts`: that file imports `test-data-dir.ts`, which replaces `SHEPHRD_DATA_DIR` with a
 * fresh folder on import, and a restarted machine has to open the same database again.
 *
 * What a test can change (free space, the GitHub login, busy agents, ...) lives in `<dataDir>/fixture.json`, so it
 * survives a restart. `/fixture/*` reads and edits it; those routes exist only here.
 *
 *   SHEPHRD_DATA_DIR=<dir> HOME=<home> node scripts/migration-fixture-host.ts      → prints "PORT <n>"
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { RequestRecord } from '@shephrd/shared';
import { config } from '../src/config.ts';
import { localOnly } from '../src/http/guard.ts';
import { redactJsonBodies } from '../src/http/redact-out.ts';
import { checkoutOf } from '../src/machine-move/checkout.ts';
import { Exports, type ExportHost } from '../src/machine-move/exports.ts';
import { startWithHandoff } from '../src/machine-move/handoff.ts';
import { inventory, repoOf, type OpenWorkspace } from '../src/machine-move/inventory.ts';
import { Jobs, type JobHost } from '../src/machine-move/jobs.ts';
import type { LiveSession, Places } from '../src/machine-move/records.ts';
import { migrationRoutes } from '../src/machine-move/routes.ts';
import { remember } from '../src/memory/memory.ts';
import '../src/artifacts/store.ts';
import { db } from '../src/store/db.ts';
import { archiveItem, markCompleted } from '../src/store/list-items.ts';
import { readPlan, savePlan } from '../src/store/plans.ts';
import { newRequest, saveRequest } from '../src/workspace-agent/ledger.ts';

// The stores the import needs that pull in the whole server: their tables, as they create them (as records.test.ts does).
db.exec(`CREATE TABLE IF NOT EXISTS closed_sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, closed_at INTEGER NOT NULL, reopened_at INTEGER, json TEXT NOT NULL, reopened_as TEXT)`);
db.exec(`CREATE TABLE IF NOT EXISTS reminders (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, status TEXT NOT NULL, next_at INTEGER, json TEXT NOT NULL)`);
db.exec(`CREATE TABLE IF NOT EXISTS attention_dismissed (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL)`);
db.exec(`CREATE TABLE IF NOT EXISTS routines (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, json TEXT NOT NULL)`);

if (!process.env.SHEPHRD_DATA_DIR || config.dataDir !== process.env.SHEPHRD_DATA_DIR) throw new Error('SHEPHRD_DATA_DIR must be set');
if (config.port === 4848) throw new Error('SHEPHRD_PORT must not be 4848');

export interface FixtureState {
  serverId: string;
  name: string;
  home: string;
  code: string;
  /** `owner/repo` → the local bare repository that stands for it on GitHub. */
  remotes: Record<string, string>;
  workspaces: OpenWorkspace[];
  /** What the destination's storage reading says. */
  freeBytes: number;
  login: 'signed-in' | 'signed-out' | 'no-gh';
  busy: Record<string, string[]>;
  live: Record<string, LiveSession[]>;
  playbook: Record<string, string>;
  /** Milliseconds the clone waits half made (a restart in clone). */
  cloneDelayMs: number;
  /** The Workspace id `openWorkspace` answers for a new checkout. */
  openAs: string;
  /** Clone URLs the destination was asked to clone. */
  cloned: string[];
  assist: { start: boolean; status: 'working' | 'idle' | null; briefs: string[]; prompts: string[] };
}

const stateFile = path.join(config.dataDir, 'fixture.json');
const read = (): FixtureState => JSON.parse(fs.readFileSync(stateFile, 'utf8')) as FixtureState;
const edit = (fn: (s: FixtureState) => void) => {
  const s = read();
  fn(s);
  fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
  return s;
};

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'task';
const placesOf = (root: string | null): Places => ({ root, worktrees: root ? path.join(config.dataDir, 'worktrees', slug(path.basename(root))) : null, home: read().home });
const artifactsDir = (ws: string) => path.join(config.dataDir, 'artifacts', ws);
const uploadsDir = (ws: string) => path.join(config.dataDir, 'uploads', ws);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** git as the fixture runs it on this machine: its fake home's config (the bare repo stands in for github.com). */
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const exportHost: ExportHost = {
  dataDir: config.dataDir,
  server: () => ({ id: read().serverId, name: read().name }),
  open: () => read().workspaces,
  placesOf,
  identity: repoOf,
  live: (ws) => read().live[ws] ?? [],
  busy: (ws) => read().busy[ws] ?? [],
  handoff: async (s) => ({ name: s.name, plan: null, request: null, content: { mode: 'terminal', text: `last words in ${s.cwd}, token ghp_${'a1B2'.repeat(9)}` }, decisions: [{ question: 'Ship it?', answer: 'yes' }] }),
  playbookOverride: (ws) => read().playbook[ws] ?? null,
  artifactsDir,
  uploadsDir,
  archive: (ws, orchestrators) => {
    // As host.ts: only what the manifest moved.
    for (const o of new Set(orchestrators)) archiveItem(o, ws);
  },
  freeBytes: async () => 1e12,
};

/** Stands in for `cloneRepo`: the same folder handling, the bare repo as GitHub, and `origin` spelled as GitHub. */
const clone: NonNullable<Parameters<typeof checkoutOf>[0]['clone']> = async (url, parent, opts, signal, made) => {
  const s = edit((x) => void x.cloned.push(url));
  const dir = path.join(parent, opts.folder!);
  fs.mkdirSync(dir);
  made();
  sh(dir, 'init', '-q', '-b', 'main', '.');
  sh(dir, 'remote', 'add', 'origin', url);
  if (s.cloneDelayMs) await sleep(s.cloneDelayMs);
  signal.throwIfAborted();
  // Fetched through the `ssh` stub on PATH (scripts/migration-fixture.ts), which serves the fixture's bare repositories.
  sh(dir, 'config', 'url.git@github.com:.insteadOf', 'https://github.com/');
  sh(dir, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
  sh(dir, 'remote', 'set-head', 'origin', 'main');
  sh(dir, 'checkout', '-q', '-B', 'main', '--track', 'origin/main');
  return dir;
};

const jobHost: JobHost = {
  dataDir: config.dataDir,
  server: () => ({ id: read().serverId, name: read().name }),
  placesOf,
  storage: async () => ({ path: config.dataDir, freeBytes: read().freeBytes, totalBytes: 2e12 }),
  artifactsDir,
  uploadsDir,
  addPlaybook: (ws, text) => {
    if (read().playbook[ws]?.trim()) return false;
    edit((x) => void (x.playbook[ws] = text));
    return true;
  },
  checkout: (repo, o) =>
    checkoutOf({
      candidates: () => read().workspaces.flatMap((w) => (w.root ? [w.root] : [])),
      identity: repoOf,
      codeDir: () => read().code,
      login: async () => read().login,
      machine: () => read().name,
      url: async (name) => `https://github.com/${name}.git`,
      gh: () => null,
      clone,
      origin: async (dir) => (fs.existsSync(path.join(dir, '.git', 'index')) ? ((r) => (r ? `${r.owner}/${r.repo}` : null))(await repoOf(dir)) : null),
    }, repo, o),
  openWorkspace: async (root) => {
    const known = read().workspaces.find((w) => w.root === root);
    if (known) return known.id;
    const id = read().openAs;
    edit((x) => void x.workspaces.push({ id, name: path.basename(root), root }));
    return id;
  },
  startAssist: async (o) => {
    if (!read().assist.start) throw new Error('no agent here');
    edit((x) => void x.assist.briefs.push(o.brief));
    return 'fixture-pane';
  },
  promptAssist: async (_pane, text) => void edit((x) => void x.assist.prompts.push(text)),
  assistStatus: () => read().assist.status,
  assistPollMs: 20,
};

const exportsHere = new Exports(exportHost);
const jobs = new Jobs(jobHost);

/** Rows of every kind a move carries, in one Workspace: what a test seeds on the source. */
function seed(ws: string, tab: string, token: string): { answered: string; pending: string } {
  const answered = newRequest(ws, `Ship the change in ${ws}`, null);
  answered.status = 'review';
  answered.sessions = [{ orchestratorId: tab, paneId: `${ws}:pA`, label: 'A' }];
  answered.chat = { kind: 'decision', question: 'Ship it?', refs: [{ kind: 'session', label: 'A', url: null, id: tab }], anchor: { paneId: `agent:${ws}`, messageId: null } as never, chosen: 'yes' } as RequestRecord['chat'];
  saveRequest(answered);
  const pending = newRequest(ws, `Pick a name for ${ws}`, null);
  pending.status = 'review';
  pending.sessions = [{ orchestratorId: tab, paneId: `${ws}:pA`, label: 'A' }];
  pending.chat = { kind: 'decision', question: 'Which name?', refs: [{ kind: 'session', label: 'A', url: null, id: tab }], anchor: { paneId: `agent:${ws}`, messageId: null } as never, chosen: null } as RequestRecord['chat'];
  pending.text = `Pick a name; the key was ${token}; work in ${read().workspaces.find((w) => w.id === ws)?.root}`;
  saveRequest(pending);
  savePlan(readPlan({ title: 'The plan', waves: [{ todos: [{ title: 'one' }] }] }, { orchestratorId: tab, workspaceId: ws }, null));
  archiveItem(`${ws}:tOld`, ws);
  remember({ kind: 'fact', ref: answered.id, workspaceId: ws, text: `Builds from ${read().workspaces.find((w) => w.id === ws)?.root} in ${ws}`, ts: 1_600_000_000_000, importance: 0.9 });
  db.prepare(`INSERT INTO reminders VALUES (?, ?, 'active', 5, ?)`).run(`rm-${ws}`, ws, JSON.stringify({ id: `rm-${ws}`, workspaceId: ws, enabled: true, nextAt: 5, builtin: null }));
  db.prepare(`INSERT INTO routines VALUES (?, ?, '{}')`).run(`rt-${ws}`, ws);
  return { answered: answered.id, pending: pending.id };
}

const app = express();
app.use(localOnly);
// The fixture's own controls: loopback only, like everything here.
app.use('/fixture', express.json({ limit: '1mb' }));
app.get('/fixture/state', (_q, res) => void res.json(read()));
app.post('/fixture/state', (req, res) => void res.json(edit((s) => Object.assign(s, req.body))));
app.post('/fixture/seed', (req, res) => void res.json(seed(String(req.body.ws), String(req.body.tab), String(req.body.token))));
app.post('/fixture/sql', (req, res) => {
  const sql = String(req.body.sql);
  if (!/^\s*select\b/i.test(sql)) return void res.status(400).json({ error: 'SELECT only' });
  res.json(db.prepare(sql).all(...((req.body.args as (string | number)[]) ?? [])));
});
// Work done on the source after its export was taken: a new card and a new (finished) Project.
app.post('/fixture/late', (req, res) => {
  const ws = String(req.body.ws);
  const r = newRequest(ws, `Late work in ${ws}`, null);
  saveRequest(r);
  markCompleted(`${ws}:tLate`, ws);
  res.json({ request: r.id, orchestrator: `${ws}:tLate` });
});
app.post('/fixture/remember', (req, res) => void res.json({ id: remember({ kind: 'fact', ref: 'x', workspaceId: String(req.body.ws), text: String(req.body.text), ts: 1_600_000_000_000, importance: 0.5 }) }));
// Reopening a moved Session, as `workspace-agent/archive.ts` does, with the launch recorded instead of run.
app.post('/fixture/reopen', async (req, res) => {
  const starts: string[][] = [];
  await startWithHandoff({ id: String(req.body.id), agentKind: 'claude', agentSessionId: null, workspaceId: String(req.body.ws) }, 'fixture-pane', async (args) => void starts.push(args));
  const file = /Read (\S+) and/.exec(starts[0]?.join(' ') ?? '')?.[1];
  res.json({ args: starts[0] ?? [], text: file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null });
});
app.post('/fixture/idle', async (_q, res) => {
  await exportsHere.idle();
  await jobs.idle();
  res.json({ ok: true });
});
// As `http/routes.ts` mounts them: the JSON parser, response redaction, then the migration routes.
const api = express.Router();
api.use(express.json({ limit: '256kb' }));
api.use(redactJsonBodies);
api.use(migrationRoutes({ exports: exportsHere, jobs, inventory: () => inventory(read().workspaces, placesOf), storage: jobHost.storage }));
app.use('/api', api);

// What was under way when this process last stopped goes on (the real server waits for herdr first).
exportsHere.resume();
jobs.resume();

const server = app.listen(0, '127.0.0.1', () => {
  const port = (server.address() as { port: number }).port;
  if (port === 4848) process.exit(3);
  process.stdout.write(`PORT ${port}\n`);
});
// The parent's pipe closing (it exited, crashed or was killed) ends this process too.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
process.stdin.resume();
