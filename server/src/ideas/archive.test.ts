import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Idea } from '@shephrd/shared';

// Its own data dir, set before anything opens the store: other files' ideas and notes never reach this list.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-archive-test-'));
process.env.SHEPHRD_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { ARCHIVE_AFTER_MS, IdeaArchiver, archiveReason, ideaAgentsOf, idleTabs } = await import('./archive.ts');
const { IDEA_TOKEN } = await import('../herdr/model.ts');
const { IDEA_JOB_TOKEN } = await import('./agent.ts');
const { ideasHome } = await import('./home.ts');
const { ideasRouter } = await import('./routes.ts');
const { getIdeaArchive, insertIdeaNote, updateStoredIdea } = await import('./store.ts');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-25T12:00:00Z');

const idea = (over: Partial<Idea>): Idea => ({
  id: 'x',
  name: 'X',
  pitch: '',
  root: '/tmp/x',
  items: [],
  done: 0,
  createdAt: new Date(NOW - 30 * DAY).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  ...over,
});
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

describe('archiveReason', () => {
  it('stale after 5 days without activity, never by creation time', () => {
    assert.equal(archiveReason(idea({ lastActivityAt: ago(6) }), NOW), 'stale');
    assert.equal(archiveReason(idea({ lastActivityAt: ago(4.9) }), NOW), null);
    // Made a month ago but touched yesterday: stays.
    assert.equal(archiveReason(idea({ createdAt: ago(30), lastActivityAt: ago(1) }), NOW), null);
    // No activity on record at all: left alone rather than guessed.
    assert.equal(archiveReason(idea({}), NOW), null);
  });

  it('graduated ideas archive at once; archived ones are left as they are', () => {
    assert.equal(archiveReason(idea({ lastActivityAt: ago(0), graduatedTo: { workspaceId: 'w', root: '/r', at: ago(0) } }), NOW), 'graduated');
    assert.equal(archiveReason(idea({ stage: 'graduated', lastActivityAt: ago(0) }), NOW), 'graduated');
    assert.equal(archiveReason(idea({ lastActivityAt: ago(9), archived: { at: ago(1), reason: 'stale' } }), NOW), null);
  });

  it('an unarchived idea stays for 5 days from then, whichever rule', () => {
    assert.equal(archiveReason(idea({ lastActivityAt: ago(20), unarchivedAt: ago(4) }), NOW), null);
    assert.equal(archiveReason(idea({ lastActivityAt: ago(20), unarchivedAt: ago(5) }), NOW), 'stale');
    const grad = { workspaceId: 'w', root: '/r', at: ago(20) };
    assert.equal(archiveReason(idea({ graduatedTo: grad, unarchivedAt: ago(1) }), NOW), null);
    assert.equal(archiveReason(idea({ graduatedTo: grad, unarchivedAt: ago(6) }), NOW), 'graduated');
  });
});

describe('idea agents', () => {
  const snap = {
    panes: [{ pane_id: 'p1', tab_id: 't1', tokens: { [IDEA_TOKEN]: 'a' } }, { pane_id: 'p2', tab_id: 't2', tokens: { [IDEA_JOB_TOKEN]: 'a' } }, { pane_id: 'p3', tab_id: 't3', tokens: {} }],
    agents: [
      { pane_id: 'p1', tab_id: 't1', agent_status: 'idle' },
      { pane_id: 'p2', tab_id: 't2', agent_status: 'working' },
      { pane_id: 'p3', tab_id: 't3', agent_status: 'idle', tokens: { [IDEA_TOKEN]: 'b' } },
    ],
  } as never;

  it('ideaAgentsOf finds planning agents and Codex jobs by their stamps', () => {
    assert.deepEqual(
      ideaAgentsOf(snap).map((a) => [a.ideaId, a.paneId, a.status]),
      [
        ['a', 'p1', 'idle'],
        ['a', 'p2', 'working'],
        ['b', 'p3', 'idle'],
      ],
    );
  });

  it('idleTabs stops idle ones and leaves busy (working or blocked) ones', () => {
    const agents = ideaAgentsOf(snap);
    assert.deepEqual(idleTabs(agents, 'a'), { close: ['t1'], busy: ['t2'] });
    assert.deepEqual(idleTabs([{ ideaId: 'c', paneId: 'p', tabId: 't', status: 'blocked' }], 'c'), { close: [], busy: ['t'] });
    assert.deepEqual(idleTabs(agents, 'nope'), { close: [], busy: [] });
  });
});

/** Every file under `dir` with its bytes' hash and mtime: archiving must leave all of it exactly as it was. */
function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${path.relative(dir, p)} ${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')} ${fs.statSync(p).mtimeMs}`);
    }
  };
  walk(dir);
  return out;
}

describe('IdeaArchiver over a temp ideas folder', () => {
  let dir: string;
  let now = NOW;
  let agents: { ideaId: string; paneId: string; tabId: string; status: 'idle' | 'working' | 'blocked' | 'done' | 'unknown'; lastActivityAt: number }[] = [];
  const closed: string[] = [];
  let archiver: InstanceType<typeof IdeaArchiver>;
  let server: ReturnType<express.Express['listen']>;
  let base: string;

  const write = (id: string, daysAgo: number) => {
    fs.mkdirSync(path.join(dir, id, 'docs'), { recursive: true });
    const md = path.join(dir, id, 'IDEA.md');
    fs.writeFileSync(md, `# ${id} — idea\n\n**Pitch:** ${id}.\n\n- [ ] PRD (docs/PRD.md)\n`);
    fs.writeFileSync(path.join(dir, id, 'notes.txt'), 'keep me');
    const t = new Date(NOW - daysAgo * DAY);
    fs.utimesSync(md, t, t);
  };

  before(async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-archive-home-')));
    dir = path.join(home, 'Documents', 'code', 'expeiremnts');
    fs.mkdirSync(dir, { recursive: true });
    write('old-idea', 8); // stale; an idle planning agent and a busy Codex job
    write('fresh-idea', 1); // touched yesterday
    write('chatty-idea', 9); // old files, but its agent took a turn an hour ago
    write('graduated-here', 0); // graduated, folder still here
    updateStoredIdea('graduated-here', { graduatedTo: { workspaceId: 'w1', root: '/elsewhere', at: new Date(NOW).toISOString() } });
    insertIdeaNote({ id: 'note-0000aaaa', title: 'Old note', note: '', createdAt: NOW - 10 * DAY, updatedAt: NOW - 7 * DAY });
    insertIdeaNote({ id: 'note-0000bbbb', title: 'New note', note: '', createdAt: NOW - 10 * DAY, updatedAt: NOW - 1 * DAY });
    ideasHome.configure({ dir: () => dir, home, agentPanes: () => new Map() });
    agents = [
      { ideaId: 'old-idea', paneId: 'p1', tabId: 't1', status: 'idle', lastActivityAt: NOW - 7 * DAY },
      { ideaId: 'old-idea', paneId: 'p2', tabId: 't2', status: 'working', lastActivityAt: 0 },
      { ideaId: 'chatty-idea', paneId: 'p3', tabId: 't3', status: 'idle', lastActivityAt: NOW - 60 * 60 * 1000 },
    ];
    archiver = new IdeaArchiver({
      home: ideasHome,
      agents: async () => agents,
      closeTab: async (t) => void closed.push(t),
      now: () => now,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', ideasRouter({ content: async () => null, sync: async () => {} } as never, { archiver, pipeline: { tick: async () => {}, list: () => [] } as never }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(() => server.close());

  it('the dry run names what the sweep would archive, archiving nothing', async () => {
    // The chatty idea's agent turn is only known once recorded (or live through `agentActivity`).
    await archiver.recordAgentActivity();
    const picked = archiver.preview().map((p) => [p.idea.id, p.reason]).sort();
    assert.deepEqual(picked, [
      ['graduated-here', 'graduated'],
      ['note-0000aaaa', 'stale'],
      ['old-idea', 'stale'],
    ]);
    assert.equal(getIdeaArchive('old-idea')?.archivedAt ?? null, null);
  });

  it('the sweep hides them, stops only idle agents, and never touches a file', async () => {
    const before = tree(dir);
    const out = await archiver.sweep();
    assert.deepEqual(out.map((o) => o.idea.id).sort(), ['graduated-here', 'note-0000aaaa', 'old-idea']);
    assert.deepEqual(closed, ['t1']); // the busy Codex job keeps running
    assert.deepEqual(out.find((o) => o.idea.id === 'old-idea')!.busy, ['t2']);
    assert.deepEqual(tree(dir), before);
    const list = (await (await fetch(`${base}/ideas`)).json()) as Idea[];
    const byId = new Map(list.map((i) => [i.id, i]));
    assert.equal(list.length, 6); // archived ones are still listed, flagged, for "N archived" and ⌘K
    assert.equal(byId.get('old-idea')!.archived?.reason, 'stale');
    assert.equal(byId.get('graduated-here')!.archived?.reason, 'graduated');
    assert.equal(byId.get('fresh-idea')!.archived, null);
    assert.equal(byId.get('chatty-idea')!.archived, null);
    assert.equal(byId.get('chatty-idea')!.lastActivityAt, new Date(NOW - 60 * 60 * 1000).toISOString());
    // Sweeping again changes nothing.
    assert.deepEqual(await archiver.sweep(), []);
  });

  it('the agent turn on record outlives its pane', async () => {
    agents = agents.filter((a) => a.ideaId !== 'chatty-idea');
    const chatty = ideasHome.get('chatty-idea')!;
    assert.equal(chatty.lastActivityAt, new Date(NOW - 60 * 60 * 1000).toISOString());
  });

  it('POST /ideas/:id/archive: unarchive keeps it 5 more days, then the sweep takes it again', async () => {
    const post = (id: string, body: unknown) => fetch(`${base}/ideas/${id}/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post('old-idea', {})).status, 400);
    assert.equal((await post('nope', { archived: false })).status, 404);
    const back = (await (await post('old-idea', { archived: false })).json()) as Idea;
    assert.equal(back.archived, null);
    assert.equal(back.unarchivedAt, new Date(NOW).toISOString());
    assert.deepEqual(await archiver.sweep(), []);
    // Days later the others go stale too; only old-idea's grace matters here.
    now = NOW + ARCHIVE_AFTER_MS - 1000;
    assert.ok(!(await archiver.sweep()).some((o) => o.idea.id === 'old-idea'));
    now = NOW + ARCHIVE_AFTER_MS + 1000;
    assert.ok((await archiver.sweep()).some((o) => o.idea.id === 'old-idea' && o.idea.archived?.reason === 'stale'));
    now = NOW;
  });

  it('manual archive of a fresh idea, and unarchive of a graduated one', async () => {
    const post = (id: string, body: unknown) => fetch(`${base}/ideas/${id}/archive`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const a = (await (await post('fresh-idea', { archived: true })).json()) as Idea;
    assert.equal(a.archived?.reason, 'manual');
    assert.ok(fs.existsSync(path.join(dir, 'fresh-idea', 'notes.txt')));
    const g = (await (await post('graduated-here', { archived: false })).json()) as Idea;
    assert.equal(g.archived, null);
    assert.deepEqual(await archiver.sweep(), []);
  });
});
