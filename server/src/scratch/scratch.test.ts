import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';
import express from 'express';

/** Scratch cleanup over temp roots, fake process lists and a fake herdr. Nothing here looks at the real /tmp. */
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-scr-')));
process.env.SHEPHRD_DATA_DIR = path.join(tmp, 'data');
process.env.HERDR_SOCKET_PATH = path.join(tmp, 'h.sock');
delete process.env.SHEPHRD_SCRATCH_CLEANUP;

const { claudeRoots, measure, mountedIn, removeFolder, shortName, slugOf, sameSlug } = await import('./folders.ts');
const { parseMacProcs, readRegistry, readUses, usesOf } = await import('./uses.ts');
const { ScratchCleanup, QUIET_MS } = await import('./cleanup.ts');
const { closingScratch, scratch, startScratchCleanup } = await import('./live.ts');
const { keepTranscriptImages } = await import('../media/chat-media.ts');
const { closeFromApp, closeSession } = await import('../workspace-agent/sessions.ts');
const { closeWorker, realControlDeps } = await import('../hierarchy/worker-control.ts');
const { fleetArchiveDeps } = await import('../ideas/archive.ts');
const { apiRouter } = await import('../http/routes.ts');
const { Fleet } = await import('../fleet.ts');
const { graduateDeps } = await import('../ideas/graduate.ts');
type Deps = InstanceType<typeof ScratchCleanup>['deps'];
type Uses = NonNullable<Awaited<ReturnType<Deps['uses']>>>;

const uid = process.getuid!();
const base = path.join(tmp, 'b');
const root = path.join(base, `claude-${uid}`);
const id = (n: number) => `${String(n).repeat(8)}-aaaa-4bbb-8ccc-dddddddddddd`;
const [A, B] = [id(1), id(2)];
const CWD = '/work/my.repo';

/** A session's two folders, with a file in each. */
function make(sessionId: string, cwd = CWD) {
  const long = path.join(root, slugOf(cwd), sessionId);
  const short = path.join(root, 's', shortName(sessionId));
  for (const d of [path.join(long, 'tasks'), path.join(long, 'scratchpad'), path.join(short, 'scratchpad')]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'f.txt'), 'x'.repeat(5000));
  }
  return { long, short };
}
const uses = (over: Partial<Uses> = {}): Uses => ({ sessions: new Set(), paths: ['/'], unknownCwds: [], ...over });
let logs: string[] = [];
const deps = (over: Partial<Deps> = {}): Deps => ({
  uid,
  bases: () => [base],
  staging: () => path.join(tmp, 'staging'),
  uses: async () => uses(),
  open: async () => [],
  transcripts: () => new Map(),
  keepImages: async () => {},
  now: () => Date.now() + 2 * QUIET_MS,
  wait: async () => {},
  log: (l) => void logs.push(l),
  ...over,
});
const cleaner = (over: Partial<Deps> = {}) => new ScratchCleanup(deps(over));
const there = (...ps: string[]) => ps.map((p) => fs.existsSync(p));

beforeEach(() => {
  logs = [];
  for (const d of [base, path.join(tmp, 'staging')]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'staging'));
});

describe('Claude Code’s layout', () => {
  it('hashes a session id to its short folder name as Claude Code does', () => {
    // A pair read off a real machine (Claude Code 2.1.346).
    assert.equal(shortName('5045617f-65e0-4bff-a8a8-dcbcc542776a'), '962653697626');
  });

  it('names a long folder cut and hashed over 200 characters', () => {
    const long = `/${'a'.repeat(250)}`;
    assert.equal(sameSlug('-work-my-repo', CWD), true);
    assert.equal(sameSlug(`${slugOf(long).slice(0, 200)}-x1y2`, long), true);
    assert.equal(sameSlug('-work-my-repo-2', CWD), false);
  });

  it('a root that is a symlink is no root', () => {
    const other = path.join(tmp, 'b2');
    fs.mkdirSync(other, { recursive: true });
    fs.symlinkSync(root, path.join(other, `claude-${uid}`));
    assert.deepEqual(claudeRoots([other, undefined, 'relative', path.join(tmp, 'none')], uid), []);
    assert.deepEqual(claudeRoots([base, base], uid), [root]);
  });
});

describe('release: a closed session', () => {
  it('both layouts go, other sessions stay, one log line', async () => {
    const a = make(A);
    const b = make(B);
    const out = await cleaner().release([A, A, 'not-an-id', '../..']);
    assert.deepEqual(there(a.long, a.short, b.long, b.short), [false, false, true, true]);
    assert.equal(out.folders.length, 2);
    assert.ok(out.bytes > 0);
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /^\[scratch\] removed 2 temp folders of closed Sessions, \d+ KB freed$/);
  });

  it('waits for the agent process to end, and leaves it when it never does', async () => {
    const a = make(A);
    let looks = 0;
    const order: string[] = [];
    await cleaner({ uses: async () => (order.push(`look ${fs.existsSync(a.long)}`), uses({ sessions: new Set(looks++ < 2 ? [A] : []) })) }).release([A]);
    assert.ok(order.length >= 3 && order.every((o) => o === 'look true'));
    assert.deepEqual(there(a.long, a.short), [false, false]);

    const b = make(B);
    const out = await cleaner({ uses: async () => uses({ sessions: new Set([B]) }) }).release([B]);
    assert.deepEqual([out.folders.length, ...there(b.long, b.short)], [0, true, true]);
  });

  it('a session herdr still has open (reopened, or moved to another harness) keeps its folders', async () => {
    const a = make(A);
    await cleaner({ open: async () => [A] }).release([A]);
    assert.deepEqual(there(a.long, a.short), [true, true]);
  });

  it('a session reopened while its images are copied keeps its folders', async () => {
    const a = make(A);
    let back = false;
    await cleaner({ keepImages: async () => void (back = true), uses: async () => uses({ sessions: new Set(back ? [A] : []) }) }).release([A]);
    assert.deepEqual(there(a.long, a.short), [true, true]);
  });

  it('an unreadable process list or herdr deletes nothing', async () => {
    const a = make(A);
    await cleaner({ uses: async () => null }).release([A]);
    await cleaner({ uses: () => Promise.reject(new Error('ps')) }).release([A]);
    await cleaner({ open: () => Promise.reject(new Error('herdr')) }).release([A]);
    assert.deepEqual(there(a.long, a.short), [true, true]);
  });

  it('a process working in it, or holding a file in it, keeps that folder only', async () => {
    const a = make(A);
    await cleaner({ uses: async () => uses({ paths: [path.join(a.long, 'scratchpad', 'server')] }) }).release([A]);
    assert.deepEqual(there(a.long, a.short), [true, false]);
  });

  it('a Claude Code whose session is unknown protects its working folder’s', async () => {
    const a = make(A);
    const b = make(B, '/work/other');
    await cleaner({ uses: async () => uses({ unknownCwds: [CWD] }), transcripts: () => new Map([[A, [slugOf(CWD)]], [B, [slugOf('/work/other')]]]) }).release([A, B]);
    assert.deepEqual(there(a.long, a.short, b.long, b.short), [true, true, false, false]);
  });

  it('a session reopened while an earlier folder is deleted keeps its own', async () => {
    const a = make(A);
    const b = make(B);
    // Each look is 10 s after the last: deleting the one before took that long.
    let clock = Date.now();
    await cleaner({ now: () => (clock += 10_000), uses: async () => uses({ sessions: new Set(fs.existsSync(a.long) ? [] : [B]) }) }).release([A, B]);
    assert.deepEqual(there(a.long, b.long, b.short), [false, true, true]);
  });

  it('a folder something is mounted in is told by its mount point, same disk or not', async () => {
    const info = '36 35 8:1 /root/repo /t/claude-0/-w/a\\040b/repo rw - ext4 /dev/sda1 rw\n';
    assert.deepEqual(['/t/claude-0/-w/a b', '/t/claude-0/-w/a b/repo', '/t/claude-0/-w/a', '/t/claude-0/-w/a b/repo/x'].map((d) => mountedIn(d, info)), [true, true, false, false]);
    assert.equal((await measure(make(A).long)).mounted, false);
  });

  it('deletes read-only folders too (Go’s module cache)', async () => {
    const a = make(A);
    fs.chmodSync(path.join(a.long, 'scratchpad'), 0o555);
    await cleaner().release([A]);
    assert.deepEqual([...there(a.long), ...fs.readdirSync(root).filter((n) => n.startsWith('shephrd-gone-'))], [false]);
  });

  it('leaves nothing behind when a read-only folder sits beside many files', async () => {
    // A failed delete used to be retried while its siblings were still being deleted, and left the folder behind.
    for (let n = 0; n < 15; n++) {
      const a = make(A);
      for (const d of ['tasks', 'scratchpad']) {
        fs.mkdirSync(path.join(a.long, d, 'pkg'), { recursive: true });
        for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(a.long, d, 'pkg', `f${i}`), 'x');
      }
      fs.chmodSync(path.join(a.long, 'scratchpad', 'pkg'), 0o555);
      await cleaner().release([A]);
      assert.deepEqual([...there(a.long, a.short), ...fs.readdirSync(root).filter((x) => x.startsWith('shephrd-gone-'))], [false, false]);
    }
  });

  it('a folder it may not chmod (an empty one of root’s) is skipped and still deleted', async () => {
    const a = make(A);
    const empty = path.join(a.long, 'scratchpad', 'rootsdir');
    fs.mkdirSync(empty);
    const real = fsp.chmod.bind(fsp);
    const chmod = mock.method(fsp, 'chmod', async (p: fs.PathLike, mode: fs.Mode) => {
      if (String(p).endsWith('rootsdir')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      return real(p, mode);
    });
    try {
      await cleaner().release([A]);
      assert.ok(chmod.mock.calls.some((c) => String(c.arguments[0]).endsWith('rootsdir')));
    } finally {
      chmod.mock.restore();
    }
    assert.deepEqual([...there(a.long, a.short), ...fs.readdirSync(root).filter((x) => x.startsWith('shephrd-gone-'))], [false, false]);
  });

  it('never follows a symlink out', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside, A), { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'k');
    fs.writeFileSync(path.join(outside, A, 'keep.txt'), 'k');
    // The project folder, the session folder, and something inside a real one.
    fs.symlinkSync(outside, path.join(root, '-linked'));
    fs.mkdirSync(path.join(root, '-p'));
    fs.symlinkSync(outside, path.join(root, '-p', A));
    const a = make(A);
    fs.symlinkSync(outside, path.join(a.long, 'scratchpad', 'link'));
    await cleaner().release([A]);
    await cleaner().sweep();
    assert.deepEqual(there(a.long, a.short), [false, false]);
    assert.deepEqual(there(path.join(outside, 'keep.txt'), path.join(outside, A, 'keep.txt')), [true, true]);
    assert.equal(await removeFolder(root, path.join(root, '-linked', A), uid), false);
    assert.equal(await removeFolder(root, path.join(root, '..', '..', 'outside'), uid), false);
    assert.equal(await removeFolder(root, root, uid), false);
  });

  it('tolerates a folder that can’t be deleted and one deleted meanwhile', async () => {
    const a = make(A);
    const gone = make(B);
    await cleaner({ keepImages: async (x) => (x === B ? fs.rmSync(gone.long, { recursive: true }) : Promise.reject(new Error('disk full'))) }).release([A, B]);
    assert.deepEqual(there(a.long, a.short, gone.long, gone.short), [true, true, false, false]);
    assert.equal((await cleaner({ bases: () => { throw new Error('boom'); } }).release([A])).folders.length, 0);
  });

  it('SHEPHRD_SCRATCH_CLEANUP=0 turns it off', async () => {
    const a = make(A);
    process.env.SHEPHRD_SCRATCH_CLEANUP = '0';
    try {
      await cleaner().release([A]);
      await cleaner().sweep();
    } finally {
      delete process.env.SHEPHRD_SCRATCH_CLEANUP;
    }
    assert.deepEqual(there(a.long, a.short), [true, true]);
  });
});

describe('sweep: agents that ended outside Shephrd', () => {
  it('only folders untouched for 24 h', async () => {
    const a = make(A);
    await cleaner({ now: Date.now }).sweep();
    await cleaner({ now: () => Date.now() + QUIET_MS - 60_000 }).sweep();
    assert.deepEqual(there(a.long, a.short), [true, true]);
    await cleaner().sweep();
    assert.deepEqual(there(a.long, a.short), [false, false]);
    assert.match(logs[0]!, /2 temp folders nobody uses/);
  });

  it('running sessions stay, however long untouched', async () => {
    const [a, b] = [make(A), make(B)];
    await cleaner({ uses: async () => uses({ sessions: new Set([A]) }), open: async () => [B] }).sweep();
    assert.deepEqual(there(a.long, a.short, b.long, b.short), [true, true, true, true]);
  });

  it('a short folder of nobody known stays while a Claude Code with an unknown session runs', async () => {
    const a = make(A);
    await cleaner({ uses: async () => uses({ unknownCwds: ['/elsewhere'] }) }).sweep();
    assert.deepEqual(there(a.long, a.short), [false, true]);
  });

  it('anything not exactly in the layout is ignored', async () => {
    const other = ['bundled-skills/2.1.3/x', 'bash-edit-diff/1-2-3/x', 'fswatch-probe-ab/probe', `noslug/${A}/x`, '-p/not-a-session/x', `-p/${A}x/x`, 's/123/scratchpad/x', 's/123456789012/other/x', `-p/${A.toUpperCase()}/x`];
    for (const f of other) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), 'x');
    }
    fs.writeFileSync(path.join(root, '-p', A), 'a file, not a folder');
    assert.equal((await cleaner().sweep()).folders.length, 0);
    assert.ok(there(...other.map((f) => path.join(root, f))).every(Boolean));
  });

  it('finishes a delete that was cut off, and Shephrd’s own staging left by a crash', async () => {
    const cut = path.join(root, 'shephrd-gone-0123456789ab');
    fs.mkdirSync(path.join(cut, 'x'), { recursive: true });
    const st = (n: string) => path.join(tmp, 'staging', n);
    for (const n of ['shephrd-gh-aB3dE6', 'shephrd-upload-aB3dE6', 'shephrd-servers', 'shephrd-gh-notes', 'shephrd-mine-aB3dE6', 'other']) fs.mkdirSync(st(n));
    await cleaner({ uses: async () => uses({ paths: [st('shephrd-upload-aB3dE6')] }) }).sweep();
    assert.equal(fs.existsSync(cut), false);
    assert.deepEqual(fs.readdirSync(path.join(tmp, 'staging')).sort(), ['other', 'shephrd-gh-notes', 'shephrd-mine-aB3dE6', 'shephrd-servers', 'shephrd-upload-aB3dE6']);
  });
});

describe('who is using what', () => {
  const p = (over: object) => ({ pid: 10, command: 'bash', cwd: '/w', files: [], session: null, foreign: false, ...over });
  it('reads sessions from the registry, command lines, the environment and open folders', () => {
    const u = usesOf([p({ command: 'claude --settings x', pid: 1 }), p({ command: `claude --resume ${B}`, pid: 2, files: [`/tmp/claude-0/-w/${B}/tasks`] }), p({ session: id(3) })], new Map([[1, A]]));
    assert.deepEqual([...u.sessions].sort(), [A, B, id(3)]);
    assert.deepEqual(u.unknownCwds, []);
  });

  it('a Claude Code with no known session protects its folder; other programs don’t', () => {
    const cwds = (command: string) => usesOf([p({ command })], new Map()).unknownCwds;
    for (const c of ['claude -p hi', '/root/.local/bin/claude', '/x/share/claude/versions/2.1.346 -p', 'node /x/node_modules/@anthropic-ai/claude-code/cli.js', 'node --max-old-space-size=8192 /x/node_modules/@anthropic-ai/claude-code/cli.js', '/Users/x/Library/Application Support/Claude/claude-code/2.1.346/claude.app/Contents/MacOS/claude --output-format stream-json', '/x/bin/claude.exe -p']) assert.deepEqual(cwds(c), ['/w'], c);
    for (const c of ['vim claude', 'claude-monitor', 'codex']) assert.deepEqual(cwds(c), [], c);
  });

  it('the `tasks` folder it holds open names its session; a file in its parent’s doesn’t', () => {
    const own = usesOf([p({ command: 'claude -p hi', files: [`/tmp/claude-0/-w/${A}/tasks`] })], new Map());
    assert.deepEqual([[...own.sessions], own.unknownCwds], [[A], []]);
    const background = usesOf([p({ command: 'claude -p hi', session: A, files: [`/tmp/claude-0/-w/${A}/tasks/b1.output`] })], new Map());
    assert.deepEqual([[...background.sessions], background.unknownCwds], [[A], ['/w']]);
  });

  it('a Claude Code whose folder can’t be read protects everything, unless it is another user’s', async () => {
    assert.deepEqual(usesOf([p({ command: 'claude', cwd: null, foreign: true })], new Map()).unknownCwds, []);
    const a = make(A);
    const u = usesOf([p({ command: 'claude', cwd: null })], new Map());
    await cleaner({ uses: async () => u, transcripts: () => new Map([[A, [slugOf(CWD)]]]) }).sweep();
    assert.deepEqual(there(a.long, a.short), [true, true]);
  });

  it('a registry record counts only while its process is the one that wrote it', () => {
    const dir = path.join(tmp, 'sessions');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ sessionId: A }));
    fs.writeFileSync(path.join(dir, '999999999.json'), JSON.stringify({ sessionId: B }));
    assert.deepEqual([...readRegistry(dir)], [[process.pid, A]]);
    if (process.platform === 'linux') {
      fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ sessionId: A, procStart: '1' }));
      assert.deepEqual([...readRegistry(dir)], []);
    }
  });

  it('parses ps and lsof', () => {
    const procs = parseMacProcs('  12   501 claude\n  13   0 zsh -l\n', `p12\nfcwd\nn/w\nf5\nn/private/tmp/claude-501/-w/${A}/tasks\nf6\nn->0x1\np99\nfcwd\nn/z\n`, 501);
    assert.deepEqual(procs, [p({ pid: 12, command: 'claude', files: [`/private/tmp/claude-501/-w/${A}/tasks`] }), p({ pid: 13, command: 'zsh -l', cwd: null, foreign: true })]);
  });

  it('the live reader sees this process', async () => {
    const u = await readUses();
    assert.ok(u && u.paths.includes(fs.realpathSync(process.cwd())));
  });
});

describe('pictures', () => {
  it('an image only the transcript names is stored before the folder goes', async () => {
    const a = make(A);
    const png = path.join(a.short, 'scratchpad', 'before.png');
    const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(40, 7)]);
    fs.writeFileSync(png, bytes);
    const transcript = path.join(tmp, `${A}.jsonl`);
    fs.writeFileSync(transcript, `not json ![\n${JSON.stringify({ message: { content: [{ type: 'text', text: `![Before](${png}) ![Text](${a.long}/scratchpad/f.png)` }] } })}\n`);
    const dataDir = process.env.SHEPHRD_DATA_DIR!;
    await cleaner({ keepImages: () => keepTranscriptImages([transcript], { dataDir, roots: [base] }) }).release([A]);
    assert.equal(fs.existsSync(png), false);
    const stored = fs.readdirSync(path.join(dataDir, 'media')).filter((f) => f.endsWith('.png'));
    assert.equal(stored.length, 1);
    assert.deepEqual(fs.readFileSync(path.join(dataDir, 'media', stored[0]!)), bytes);
  });
});

describe('every close path', () => {
  const W = id(4);
  const agent = (n: string, tab: string, session: string, ws = 'w1', tokens = {}) => ({ agent: 'claude', agent_session: { agent: 'claude', kind: 'id', source: 't', value: session }, agent_status: 'idle', cwd: tmp, pane_id: n, tab_id: tab, workspace_id: ws, tokens });
  const all = [agent('p1', 't1', A), agent('p2', 't1', B), agent('p3', 't3', W, 'w3'), agent('p5', 't5', id(5), 'ideas', { shephrd_idea: 'i1' })];
  let agents: typeof all = [];
  const snapshot = () => ({ agents, panes: agents.map((a) => ({ pane_id: a.pane_id, tab_id: a.tab_id, workspace_id: a.workspace_id, cwd: a.cwd, tokens: a.tokens })), tabs: [], workspaces: [] });
  const calls: string[] = [];
  let refuse = false;
  // herdr as far as closing goes: what it closes is gone from its next snapshot.
  const herdr = net.createServer((s) => {
    s.setEncoding('utf8');
    s.on('data', (d: string) => {
      const { id: rid, method, params: q } = JSON.parse(d) as { id: string; method: string; params: Record<string, string> };
      if (method === 'session.snapshot') return void s.write(`${JSON.stringify({ id: rid, result: { snapshot: snapshot() } })}\n`);
      calls.push(method);
      if (refuse) return void s.write(`${JSON.stringify({ id: rid, error: { code: 'error', message: 'no' } })}\n`);
      agents = agents.filter((a) => a.tab_id !== q.tab_id && a.pane_id !== q.pane_id && a.workspace_id !== q.workspace_id);
      s.write(`${JSON.stringify({ id: rid, result: {} })}\n`);
    });
    s.on('error', () => {});
  });
  const listening = new Promise<void>((r) => herdr.listen(process.env.HERDR_SOCKET_PATH!, r));
  const real = scratch.deps;
  let done: Promise<unknown>[] = [];
  const release = scratch.release.bind(scratch);
  const made = new Map<string, ReturnType<typeof make>>();

  const fleet = () =>
    ({
      state: { workspaces: [{ id: 'w1', root: tmp }] },
      snapshot: snapshot(),
      transcriptSessionOf: () => null,
      orchestrators: () => [],
      herdrAgent: () => ({ cwd: tmp }),
      refreshNow: () => {},
      sync: async () => {},
    }) as never;
  const worker = { paneId: 'p3', workspaceId: 'w3', runner: 'local' };
  const tab = (over = {}) => ({ id: 't1', workspaceId: 'w1', name: 'One', level: 'project', status: 'idle', leadPaneId: 'p1', spawned: [], session: null, plan: null, agents: [{ paneId: 'p1', cwd: tmp, kind: 'claude', status: 'idle', sessionId: A }], ...over }) as never;
  /** Which sessions' folders are left once the cleanup settled. */
  const left = async () => {
    await Promise.all(done);
    return [...made].filter(([, f]) => fs.existsSync(f.long) || fs.existsSync(f.short)).map(([k]) => k);
  };

  beforeEach(async () => {
    await listening;
    agents = [...all];
    refuse = false;
    calls.length = 0;
    done = [];
    made.clear();
    for (const a of all) made.set(a.agent_session.value, make(a.agent_session.value));
    scratch.deps = deps({ open: async () => agents.map((a) => a.agent_session.value) });
    scratch.release = (ids) => {
      const p = release(ids);
      done.push(p);
      return p;
    };
  });
  afterEach(() => {
    scratch.deps = real;
    scratch.release = release;
  });
  after(() => void herdr.close());

  it('closeSession (the agent’s tool, auto-close, discard): every agent of the tab, and no other', async () => {
    for (const opts of [{ reason: 'asked' }, { reason: 'delivered', auto: true }, { reason: 'dropped', discard: true }]) {
      agents = [...all];
      for (const x of [A, B]) make(x);
      const n = opts.reason;
      // One close per tab id a minute: each round is another tab.
      agents = agents.map((a) => (a.tab_id === 't1' ? { ...a, tab_id: n } : a));
      const out = await closeSession(fleet(), tab({ id: n }), opts);
      assert.equal(out.closed, true, n);
      assert.deepEqual(await left(), [W, id(5)], n);
    }
  });

  it('a close herdr refused deletes nothing', async () => {
    refuse = true;
    await assert.rejects(closeSession(fleet(), tab(), { reason: 'x' }));
    assert.deepEqual(await left(), [A, B, W, id(5)]);
  });

  it('the app’s close: the Workers it stops too', async () => {
    const out = await closeFromApp(fleet(), {} as never, tab({ spawned: [worker] }), { discard: false, confirmed: true });
    assert.deepEqual([out.closed, out.stoppedWorkers], [true, 1]);
    assert.deepEqual(await left(), [id(5)]);
  });

  it('an older Session in its own herdr workspace', async () => {
    const out = await closeSession(fleet(), tab({ id: 't3', workspaceId: 'w1', leadPaneId: 'p3', agents: [{ paneId: 'p3', cwd: tmp, kind: 'claude', status: 'idle', sessionId: W }], session: { inTab: false, herdrWorkspaceId: 'w3', branch: null, path: tmp, requestId: null } }), { reason: 'x', discard: true });
    assert.equal(out.closed, true);
    assert.deepEqual(calls, ['worktree.remove']);
    assert.deepEqual(await left(), [A, B, id(5)]);
  });

  it('close_worker, in its own workspace or the Project’s', async () => {
    const caller = (ws: string) => ({ paneId: 'p1', level: 'project', workspace: { id: 'w1' }, orchestrator: { id: 't1', workspaceId: ws, spawned: [worker] } }) as never;
    for (const [ws, method] of [['w1', 'worktree.remove'], ['w3', 'pane.close']] as const) {
      agents = [...all];
      make(W);
      await closeWorker(caller(ws), { worker: 'p3', discard: true }, realControlDeps(fleet()));
      assert.equal(calls.at(-1), method);
      assert.deepEqual(await left(), [A, B, id(5)]);
    }
  });

  it('archiving and graduating an idea', async () => {
    await fleetArchiveDeps(fleet()).closeTab('t5');
    assert.deepEqual(await left(), [A, B, W]);
    agents = [...all];
    make(id(5));
    await graduateDeps(fleet()).closeIdeaTabs('i1');
    assert.deepEqual(await left(), [A, B, W]);
  });

  it('the cleanup never holds the close up, nor fails it', async () => {
    scratch.deps = deps({ uses: () => new Promise(() => {}) });
    assert.equal((await closeSession(fleet(), tab({ id: 'slow' }), { reason: 'x' })).closed, true);
    scratch.deps = deps({ bases: () => { throw new Error('boom'); } });
    assert.equal((await closeSession(fleet(), tab({ id: 'bad' }), { reason: 'x' })).closed, true);
  });

  it('a conversation that went on in another harness: kept while its tab is open, gone with it', async () => {
    const C = id(6);
    made.set(C, make(C));
    const f = fleet() as { snapshot: unknown };
    startScratchCleanup(f as never, (t) => (t === 't1' ? [{ sourceSessionId: C, sourceClosed: true }, { sourceSessionId: W, sourceClosed: false }] : []));
    assert.deepEqual((await real.open())!.sort(), [A, B, W, id(5), C].sort());
    const free = closingScratch(f as never, { tab: 't1' });
    agents = agents.filter((x) => x.tab_id !== 't1');
    f.snapshot = null; // The ids were taken before the tab closed.
    free();
    assert.deepEqual(await left(), [W, id(5)]);
  });

  it('POST /orchestrators/:id/close', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter(Object.assign(new Fleet(), { snapshot: snapshot(), orchestrators: () => [tab()] }) as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}/api/orchestrators/t1/close`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"force":true}' });
      assert.deepEqual([r.status, ((await r.json()) as { closed: boolean }).closed], [200, true]);
      assert.deepEqual(await left(), [W, id(5)]);
    } finally {
      server.close();
    }
  });
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  // `apiRouter` starts timers that would keep this file running.
  setTimeout(() => process.exit(), 200).unref();
});
