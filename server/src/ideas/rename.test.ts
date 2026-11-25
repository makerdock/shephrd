import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { IdeaNameSuggestion, RenameIdeaResult } from '@shephrd/shared';

// Its own data dir, set before anything opens the store: other files' ideas and notes never reach this list.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-rename-test-'));
process.env.SHEPHRD_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
// The rename commits IDEA.md with git: an identity that doesn't depend on the machine's config.
Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });

const { IDEA_TOKEN } = await import('../herdr/model.ts');
const { IDEA_JOB_TOKEN } = await import('./agent.ts');
const { ideasHome } = await import('./home.ts');
const { setIdeaName, parseIdeaMd } = await import('./idea-md.ts');
const { aiNamer } = await import('./naming.ts');
const { commitIdeaFiles } = await import('./pipeline.ts');
const { ideaTabLabels, readIdeaName, tabLabelFor } = await import('./rename.ts');
const { ideasRouter } = await import('./routes.ts');
const { getIdeaNote, insertIdeaNote, updateStoredIdea } = await import('./store.ts');

const LONG = 'A iphone game that leverages accelerometer to tilt a marble through a maze';

describe('setIdeaName', () => {
  it('replaces only the title line, CRLF and every other byte kept', () => {
    const md = `# ${LONG} — idea\r\n\r\nThe pitch.\r\n\r\n## Checklist\r\n- [x] PRD — docs/PRD.md\r\n`;
    const out = setIdeaName(md, 'Tilt Maze');
    assert.equal(out, md.replace(`# ${LONG} — idea`, '# Tilt Maze'));
    assert.equal(parseIdeaMd(out, 'f').name, 'Tilt Maze');
    assert.equal(parseIdeaMd(out, 'f').items.prd.checked, true);
  });

  it('a file without a title gets one on top; a `##` heading is not the title', () => {
    assert.equal(setIdeaName('## Pitch\nx\n', 'Tilt'), '# Tilt\n\n## Pitch\nx\n');
  });
});

describe('readIdeaName', () => {
  it('one trimmed line, 1–120 characters', () => {
    assert.equal(readIdeaName({ name: '  Tilt \n Maze ' }), 'Tilt Maze');
    assert.equal(readIdeaName({ name: 'Mazes/Marbles' }), 'Mazes/Marbles'); // the folder is never renamed, so a / is fine
    for (const bad of [{}, { name: 3 }, { name: '  ' }, { name: 'x'.repeat(121) }, { name: 'a\u0000b' }]) assert.throws(() => readIdeaName(bad), { status: 400 } as never);
  });
});

describe('tab labels', () => {
  const snap = {
    tabs: [
      { tab_id: 't1', label: 'A iphone game that leverages accelerometer to ti' },
      { tab_id: 't2', label: 'A iphone game that leverages acc · mockups' },
      { tab_id: 't3', label: 'Other' },
    ],
    panes: [
      { pane_id: 'p1', tab_id: 't1', tokens: { [IDEA_TOKEN]: 'game' } },
      { pane_id: 'p2', tab_id: 't2', tokens: { [IDEA_JOB_TOKEN]: 'game' } },
      { pane_id: 'p3', tab_id: 't3', tokens: { [IDEA_TOKEN]: 'other' } },
    ],
    agents: [],
  } as never;

  it("finds the idea's planning tab and its Codex jobs, and keeps a job's suffix", () => {
    const tabs = ideaTabLabels(snap, 'game');
    assert.deepEqual(
      tabs.map((t) => [t.tabId, t.job]),
      [
        ['t1', false],
        ['t2', true],
      ],
    );
    assert.equal(tabLabelFor('Tilt Maze', tabs[0]!), 'Tilt Maze');
    assert.equal(tabLabelFor('Tilt Maze', tabs[1]!), 'Tilt Maze · mockups');
    assert.equal(tabLabelFor('x'.repeat(60), tabs[0]!).length, 48);
  });
});

describe('POST /ideas/:id/rename and /suggest-name', () => {
  let dir = '';
  let base = '';
  let server: ReturnType<express.Express['listen']>;
  let snapshotDown = false;
  let ask: (prompt: string, signal: AbortSignal) => Promise<string> = async () => '{"name": "Tilt Maze", "slug": "tilt-maze"}';
  const renamed: [string, string][] = [];
  const failTabs = new Set<string>();
  const commits: string[] = [];
  // herdr's tab labels, which a relabel changes.
  const labels = new Map([
    ['t-plan', LONG.slice(0, 48)],
    ['t-job', `${LONG.slice(0, 32)} · brand`],
  ]);
  const snap = () => ({
    tabs: [...labels].map(([tab_id, label]) => ({ tab_id, label })),
    panes: [
      { pane_id: 'p-plan', tab_id: 't-plan', tokens: { [IDEA_TOKEN]: 'game' } },
      { pane_id: 'p-job', tab_id: 't-job', tokens: { [IDEA_JOB_TOKEN]: 'game' } },
    ],
    // The planning agent is mid-turn: a rename must not wait for it, stop it or move its folder.
    agents: [{ pane_id: 'p-plan', tab_id: 't-plan', agent_status: 'working', tokens: { [IDEA_TOKEN]: 'game' } }],
  });

  const write = (id: string, name: string, description: string | null) => {
    const root = path.join(dir, id);
    fs.mkdirSync(path.join(root, 'docs', 'brief'), { recursive: true });
    fs.writeFileSync(path.join(root, 'IDEA.md'), `# ${name}\n\nThe pitch for ${id}.\n\n## Checklist\n- [ ] PRD — docs/PRD.md\n`);
    if (description) fs.writeFileSync(path.join(root, 'docs', 'brief', 'DESCRIPTION.md'), `# ${name}\n\n${description}\n\n## Attachments\n- ![a](attachment-1.png)\n`);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root });
  };
  const post = async (url: string, body: unknown = {}) => {
    const res = await fetch(`${base}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  before(async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-rename-home-')));
    dir = path.join(home, 'Documents', 'code', 'expeiremnts');
    fs.mkdirSync(dir, { recursive: true });
    write('game', LONG, `${LONG}. You tilt the phone and the marble rolls.`);
    write('bare', 'Bare', null);
    write('grad', 'Grad', 'whatever');
    updateStoredIdea('grad', { graduatedTo: { workspaceId: 'w1', root: '/elsewhere', at: new Date().toISOString() } });
    insertIdeaNote({ id: 'note-0000cccc', title: 'quick note', note: 'a budgeting app for couples', createdAt: Date.now(), updatedAt: Date.now() });
    ideasHome.configure({ dir: () => dir, home, agentPanes: () => new Map([['game', 'p-plan']]) });
    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      ideasRouter({ content: async () => null, sync: async () => {} } as never, {
        pipeline: { tick: async () => {}, list: () => [] } as never,
        archiver: {} as never,
        rename: {
          snapshot: async () => {
            if (snapshotDown) throw new Error('herdr is not running');
            return snap() as never;
          },
          renameTab: async (tabId, label) => {
            if (failTabs.has(tabId)) throw new Error('no such tab');
            renamed.push([tabId, label]);
            labels.set(tabId, label);
          },
          commit: async (root, files, message) => {
            commits.push(message);
            await commitIdeaFiles(root, files, message);
          },
        },
        namer: aiNamer((p, s) => ask(p, s), 200),
      }),
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(() => server.close());

  it('renames while its agent is working: the name everywhere, the folder and id untouched, both tabs relabelled', async () => {
    const before = fs.readdirSync(dir).sort();
    const { status, body } = await post('/ideas/game/rename', { name: 'Tilt Maze' });
    assert.equal(status, 200);
    const out = body as unknown as RenameIdeaResult;
    assert.equal(out.previousName, LONG);
    assert.equal(out.idea.id, 'game');
    assert.equal(out.idea.name, 'Tilt Maze');
    assert.equal(out.idea.root, path.join(dir, 'game'));
    assert.equal(out.tabsRenamed, 2);
    assert.equal(out.tabError, null);
    assert.deepEqual(renamed, [
      ['t-plan', 'Tilt Maze'],
      ['t-job', 'Tilt Maze · brand'],
    ]);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    assert.ok(!fs.readdirSync(path.join(dir, 'game')).some((f) => f.includes('rename')), 'no temp file left behind');
    // The list (and so the sidebar and ⌘K) reads the new name; the agent is still the idea's.
    const list = (await (await fetch(`${base}/ideas`)).json()) as { id: string; name: string; agentPaneId?: string }[];
    assert.equal(list.find((i) => i.id === 'game')?.name, 'Tilt Maze');
    assert.equal(list.find((i) => i.id === 'game')?.agentPaneId, 'p-plan');
    // IDEA.md's title changed and was committed on main; the rest of the file is as it was.
    const md = fs.readFileSync(path.join(dir, 'game', 'IDEA.md'), 'utf8');
    assert.equal(md, `# Tilt Maze\n\nThe pitch for game.\n\n## Checklist\n- [ ] PRD — docs/PRD.md\n`);
    assert.equal(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: path.join(dir, 'game') }).toString().trim(), 'idea: rename to "Tilt Maze"');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: path.join(dir, 'game') }).toString().trim(), '');
  });

  it('renaming to the same name again changes nothing and commits nothing', async () => {
    const n = commits.length;
    renamed.length = 0;
    const { body } = await post('/ideas/game/rename', { name: 'Tilt Maze' });
    assert.equal((body as unknown as RenameIdeaResult).tabsRenamed, 0);
    assert.equal(commits.length, n);
  });

  it("stands when herdr is down or a tab can't be relabelled, and says so", async () => {
    failTabs.add('t-job');
    const one = (await post('/ideas/game/rename', { name: 'Marble Run' })).body as unknown as RenameIdeaResult;
    assert.equal(one.idea.name, 'Marble Run');
    assert.equal(one.tabsRenamed, 1);
    assert.match(one.tabError ?? '', /a tab kept the old label: no such tab/);
    failTabs.clear();
    snapshotDown = true;
    const two = (await post('/ideas/game/rename', { name: 'Tilt Maze' })).body as unknown as RenameIdeaResult;
    snapshotDown = false;
    assert.equal(two.idea.name, 'Tilt Maze');
    assert.match(two.tabError ?? '', /herdr is not running/);
  });

  it('a note renames its title; a graduated idea, a bad name and no idea are refused', async () => {
    const note = (await post('/ideas/note-0000cccc/rename', { name: 'Couples Budget' })).body as unknown as RenameIdeaResult;
    assert.equal(note.idea.name, 'Couples Budget');
    assert.equal(getIdeaNote('note-0000cccc')?.title, 'Couples Budget');
    assert.equal((await post('/ideas/grad/rename', { name: 'X' })).status, 409);
    assert.equal((await post('/ideas/game/rename', { name: '' })).status, 400);
    assert.equal((await post('/ideas/nope/rename', { name: 'X' })).status, 404);
    assert.equal((await post('/ideas/..%2Fetc/rename', { name: 'X' })).status, 404);
  });

  it("suggest-name asks the AI with the idea's description (not its old name) and saves nothing", async () => {
    let prompt = '';
    ask = async (p) => {
      prompt = p;
      return '{"name": "Tilt Maze", "slug": "tilt-maze"}';
    };
    const before = fs.readFileSync(path.join(dir, 'game', 'IDEA.md'), 'utf8');
    const { status, body } = await post('/ideas/game/suggest-name');
    assert.equal(status, 200);
    assert.deepEqual(body as unknown as IdeaNameSuggestion, { name: 'Tilt Maze', source: 'ai' });
    assert.match(prompt, /You tilt the phone and the marble rolls/);
    assert.doesNotMatch(prompt, /Attachments/);
    assert.equal(fs.readFileSync(path.join(dir, 'game', 'IDEA.md'), 'utf8'), before);
  });

  it('suggest-name falls back to the description when the AI fails, times out or answers badly', async () => {
    for (const fail of [
      async () => {
        throw new Error('not logged in');
      },
      () => new Promise<string>(() => {}), // never answers: the 200 ms cap here, 5 s for real
      async () => 'Sure! How about "The Amazing Marble Tilting Experience"?',
    ]) {
      ask = fail;
      const { status, body } = await post('/ideas/game/suggest-name');
      assert.equal(status, 200);
      const s = body as unknown as IdeaNameSuggestion;
      assert.equal(s.source, 'heuristic');
      assert.ok(s.name.length > 0 && s.name.split(' ').length <= 6, s.name);
    }
  });

  it('suggest-name works without a brief (the pitch) and for a note; refuses a graduated idea and no idea', async () => {
    let prompt = '';
    ask = async (p) => {
      prompt = p;
      return '{"name": "Barely"}';
    };
    assert.equal((await post('/ideas/bare/suggest-name')).body.name, 'Barely');
    assert.match(prompt, /The pitch for bare/);
    await post('/ideas/note-0000cccc/suggest-name');
    assert.match(prompt, /a budgeting app for couples/);
    assert.equal((await post('/ideas/grad/suggest-name')).status, 409);
    assert.equal((await post('/ideas/nope/suggest-name')).status, 404);
  });
});
