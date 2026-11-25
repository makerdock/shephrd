import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import type { GraduateIdeaPreview, GraduateIdeaResult } from '@shephrd/shared';
import { IDEA_TOKEN, IDEAS_ROLE, ROLE_TOKEN } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { RootError } from '../workspaces/open.ts';
import { createIdea } from './create.ts';
import { GRADUATE_COMMIT, type GraduateDeps, destinationFor, githubQuestion, graduateIdea, ideaTabs, moveFolder, previewGraduation, resolveProjectsDir, treeListing, workspaceBrief } from './graduate.ts';
import { IDEA_ITEMS, setChecked } from './idea-md.ts';
import { IdeasHome, ideasHome } from './home.ts';
import { IdeaPipeline } from './pipeline.ts';
import { ideasRouter } from './routes.ts';
import { getStoredIdea, updateStoredIdea } from './store.ts';

/** A temp "home" with `Documents/code/expeiremnts` (the ideas folder) inside it: tests never touch the real ones. */
function tempHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-graduate-home-')));
  const projects = path.join(home, 'Documents', 'code');
  const dir = path.join(projects, 'expeiremnts');
  fs.mkdirSync(dir, { recursive: true });
  return { home, projects, dir };
}

/** A new idea with its outputs written and `done` of its items (all six by default) checked in IDEA.md. */
async function fixtureIdea(dir: string, name: string, done = IDEA_ITEMS.length) {
  const made = await createIdea(dir, { description: `${name}: a plant watering reminder for busy people.`, name });
  const root = made.root;
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'design', 'brand'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'PRD.md'), '# PRD\n');
  fs.writeFileSync(path.join(root, 'docs', 'FLOWS.md'), '# Flows\n');
  fs.writeFileSync(path.join(root, 'docs', 'SCREENS.md'), '# Screens\n');
  fs.mkdirSync(path.join(root, 'research'), { recursive: true });
  fs.mkdirSync(path.join(root, 'landing', 'shots'), { recursive: true });
  fs.writeFileSync(path.join(root, 'research', 'RESEARCH.md'), '# Research\n');
  fs.writeFileSync(path.join(root, 'landing', 'LANDING.md'), '# Landing\n');
  fs.writeFileSync(path.join(root, 'landing', 'shots', 'desktop.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(root, 'design', 'brand', 'DESIGN.md'), '# Design system\n');
  fs.writeFileSync(path.join(root, 'design', 'brand', 'logo-1.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  let md = fs.readFileSync(path.join(root, 'IDEA.md'), 'utf8');
  for (const spec of IDEA_ITEMS.slice(0, done)) md = setChecked(md, spec.id, true);
  fs.writeFileSync(path.join(root, 'IDEA.md'), md);
  return made;
}

interface Calls {
  closed: string[];
  opened: string[];
  waited: string[];
  sent: { workspaceId: string; text: string }[];
  cards: { workspaceId: string; body: Record<string, unknown> }[];
}

function fakeDeps(t: ReturnType<typeof tempHome>, over: Partial<GraduateDeps> = {}): { deps: GraduateDeps; calls: Calls } {
  const calls: Calls = { closed: [], opened: [], waited: [], sent: [], cards: [] };
  ideasHome.configure({ dir: () => t.dir, home: t.home, agentPanes: () => new Map() });
  const deps: GraduateDeps = {
    home: ideasHome,
    projectsDir: () => resolveProjectsDir(t.projects, t.home),
    closeIdeaTabs: async (id) => void calls.closed.push(id),
    openWorkspace: async (root) => {
      calls.opened.push(root);
      return { workspaceId: 'wNew' };
    },
    waitForAgent: async (id) => void calls.waited.push(id),
    sendToAgent: (workspaceId, text) => void calls.sent.push({ workspaceId, text }),
    askDecision: async (workspaceId, body) => {
      calls.cards.push({ workspaceId, body });
      return 'ask:r1';
    },
    ...over,
  };
  return { deps, calls };
}

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

describe('graduating an idea', () => {
  it('refuses an idea with an item still open (3/6), and leaves it where it was', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Half Done', 3);
    const { deps, calls } = fakeDeps(t);
    await assert.rejects(graduateIdea(deps, made.id), (e: Error & { status?: number }) => e.status === 409 && /6\/6.*3\/6/.test(e.message));
    assert.ok(fs.existsSync(path.join(t.dir, made.id, 'IDEA.md')));
    assert.deepEqual(calls.closed, []);
    assert.equal(getStoredIdea(made.id)?.graduatedTo ?? null, null);
    const preview = previewGraduation(deps, made.id);
    assert.equal(preview.ready, false);
    assert.equal(preview.destination, path.join(t.projects, made.id));
    await assert.rejects(graduateIdea(deps, 'no-such-idea'), (e: Error & { status?: number }) => e.status === 404);
  });

  it('an older idea (four items in its IDEA.md, before Research and Landing page) still graduates at 4/4', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Old Timer', 0);
    const md = ['# Old Timer', '', 'A pitch.', '', '## Checklist', '- [x] PRD — docs/PRD.md', '- [x] User flows — docs/FLOWS.md', '- [x] Screens — docs/SCREENS.md', '- [x] Logo & branding — design/brand/', ''].join('\n');
    fs.writeFileSync(path.join(made.root, 'IDEA.md'), md);
    const { deps } = fakeDeps(t);
    const idea = ideasHome.get(made.id)!;
    assert.deepEqual(idea.items.map((i) => i.id), ['prd', 'flows', 'screens', 'brand']);
    assert.equal(idea.items.at(-1)!.label, 'Logo & branding');
    assert.equal(idea.done, 4);
    assert.deepEqual(previewGraduation(deps, made.id), { destination: path.join(t.projects, 'old-timer'), ready: true, reason: null });
    const brief = workspaceBrief(idea, made.root);
    assert.match(brief, /all 4 done/);
    assert.doesNotMatch(brief, /Research|Landing page/);
    assert.match(brief, /Logos and branding/);
  });

  it('a 6/6 idea: tabs closed, committed on main, moved, Workspace opened, agent briefed, GitHub card up', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Plant Pal');
    const { deps, calls } = fakeDeps(t);
    const preview: GraduateIdeaPreview = previewGraduation(deps, made.id);
    assert.deepEqual(preview, { destination: path.join(t.projects, 'plant-pal'), ready: true, reason: null });

    const out: GraduateIdeaResult = await graduateIdea(deps, made.id);
    const dest = path.join(t.projects, 'plant-pal');
    assert.equal(out.root, dest);
    assert.equal(out.workspaceId, 'wNew');
    assert.equal(out.card, 'ask:r1');
    assert.equal(out.error, null);
    // Moved, not copied: the ideas folder keeps only live ideas.
    assert.ok(!fs.existsSync(path.join(t.dir, made.id)));
    assert.ok(fs.existsSync(path.join(dest, 'docs', 'PRD.md')));
    // Everything committed on main.
    assert.equal(git(dest, 'symbolic-ref', '--short', 'HEAD'), 'main');
    assert.equal(git(dest, 'log', '-1', '--format=%s'), GRADUATE_COMMIT);
    assert.equal(git(dest, 'status', '--porcelain'), '');
    assert.match(git(dest, 'ls-files'), /design\/brand\/logo-1\.png/);
    // In order: its tabs closed, the Workspace opened on the new folder, its agent waited for and briefed, the card.
    assert.deepEqual(calls.closed, [made.id]);
    assert.deepEqual(calls.opened, [dest]);
    assert.deepEqual(calls.waited, ['wNew']);
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.sent[0]!.workspaceId, 'wNew');
    const brief = calls.sent[0]!.text;
    for (const p of ['IDEA.md', 'research/RESEARCH.md', 'docs/PRD.md', 'docs/FLOWS.md', 'docs/SCREENS.md', 'landing/LANDING.md', 'design/brand/DESIGN.md', 'design/brand/logo-1.png', dest]) assert.ok(brief.includes(p), `brief names ${p}`);
    assert.match(brief, /all 6 done/);
    assert.match(brief, /gh api user\/orgs/);
    assert.match(brief, /Never create the repo without that pick/);
    assert.equal(calls.cards.length, 1);
    assert.equal(calls.cards[0]!.body.question, githubQuestion('Plant Pal'));
    const choices = calls.cards[0]!.body.choices as { label: string; recommended?: boolean }[];
    assert.deepEqual(choices.map((c) => [c.label, !!c.recommended]), [['Create private', true], ['Not now', false]]);
    // The record.
    assert.equal(out.idea.graduatedTo?.workspaceId, 'wNew');
    assert.equal(out.idea.graduatedTo?.root, dest);
    assert.equal(out.idea.root, dest);
    // Again: refused, nothing more happens.
    await assert.rejects(graduateIdea(deps, made.id), (e: Error & { status?: number }) => e.status === 409 && /Already graduated/.test(e.message));
    assert.equal(calls.opened.length, 1);
  });

  it('slug collision: an existing folder in ~/Documents/code gets -2, never touched', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Plant Pal');
    fs.mkdirSync(path.join(t.projects, 'plant-pal'));
    fs.writeFileSync(path.join(t.projects, 'plant-pal', 'keep.txt'), 'mine');
    const { deps } = fakeDeps(t);
    const out = await graduateIdea(deps, made.id);
    assert.equal(out.root, path.join(t.projects, 'plant-pal-2'));
    assert.deepEqual(fs.readdirSync(path.join(t.projects, 'plant-pal')), ['keep.txt']);
    // A symlink taking the name counts as taken too.
    fs.symlinkSync('/tmp', path.join(t.projects, 'other'));
    assert.equal(destinationFor(t.projects, 'other', t.dir), path.join(t.projects, 'other-2'));
    // The ideas folder itself is never a destination.
    assert.equal(destinationFor(t.projects, 'expeiremnts', t.dir), path.join(t.projects, 'expeiremnts-2'));
  });

  it('a projects folder outside home is refused', () => {
    const t = tempHome();
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-outside-')));
    assert.throws(() => resolveProjectsDir(outside, t.home), /inside your home folder/);
    assert.throws(() => resolveProjectsDir('relative/dir', t.home), /absolute/);
  });

  it('cross-volume: rename fails with EXDEV, so it copies, verifies and removes the source', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Far Away');
    fs.symlinkSync('docs/PRD.md', path.join(made.root, 'PRD-link.md'));
    const exdev = () => {
      throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' });
    };
    const before = treeListing(made.root);
    const dest = path.join(t.projects, 'far-away');
    assert.equal(moveFolder(made.root, dest, { rename: exdev }), 'copied');
    assert.ok(!fs.existsSync(made.root));
    assert.deepEqual(treeListing(dest), before);
    assert.equal(fs.readlinkSync(path.join(dest, 'PRD-link.md')), 'docs/PRD.md');

    // Any other rename error is not swallowed, and nothing is copied.
    const t2 = tempHome();
    const m2 = await fixtureIdea(t2.dir, 'Stuck');
    const eperm = () => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    };
    assert.throws(() => moveFolder(m2.root, path.join(t2.projects, 'stuck'), { rename: eperm }), /not permitted/);
    assert.ok(fs.existsSync(m2.root));
    assert.ok(!fs.existsSync(path.join(t2.projects, 'stuck')));
  });

  it('a copy that does not match is removed and the source stays', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Bad Copy');
    const dest = path.join(t.projects, 'bad-copy');
    const realCp = fs.cpSync;
    // A copy that silently drops a file.
    (fs as { cpSync: typeof fs.cpSync }).cpSync = ((src: string, to: string, o: fs.CopySyncOptions) => {
      realCp(src, to, o);
      fs.rmSync(path.join(to, 'docs', 'FLOWS.md'));
    }) as typeof fs.cpSync;
    try {
      assert.throws(() => moveFolder(made.root, dest, { rename: () => { throw Object.assign(new Error('x'), { code: 'EXDEV' }); } }), /did not match/);
    } finally {
      (fs as { cpSync: typeof fs.cpSync }).cpSync = realCp;
    }
    assert.ok(fs.existsSync(path.join(made.root, 'docs', 'FLOWS.md')));
    assert.ok(!fs.existsSync(dest));
  });

  it('the graduated record survives a rescan: listed and readable after the folder is gone, and its id is never reused', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Fern Friend');
    const { deps } = fakeDeps(t);
    await graduateIdea(deps, made.id);
    // A fresh IdeasHome (a restarted server) scanning the same folder.
    const fresh = new IdeasHome({ dir: () => t.dir, home: t.home, agentPanes: () => new Map() });
    const listed = fresh.list().find((i) => i.id === made.id);
    assert.ok(listed, 'still listed');
    assert.equal(listed.graduatedTo?.workspaceId, 'wNew');
    assert.equal(listed.root, path.join(t.projects, 'fern-friend'));
    assert.equal(listed.done, 6);
    assert.equal(listed.agentPaneId, null);
    assert.ok(listed.items.every((i) => !i.media), 'no file URLs that no longer resolve');
    assert.equal(fresh.get(made.id)?.name, 'Fern Friend');
    assert.equal(fresh.root(made.id), null, 'no files are served from a graduated idea');
    // A new idea with the same name takes the next id rather than inheriting the graduation.
    const again = await createIdea(t.dir, { description: 'Fern Friend again', name: 'Fern Friend' });
    assert.equal(again.id, 'fern-friend-2');
    assert.equal(fresh.get('fern-friend-2')?.graduatedTo, null);
  });

  it('herdr down after the move: the move stands, the error says so, and graduating again opens the Workspace', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Retry Me');
    let up = false;
    const { deps, calls } = fakeDeps(t, {
      openWorkspace: async (root) => {
        if (!up) throw new Error('herdr socket not found');
        calls.opened.push(root);
        return { workspaceId: 'wR' };
      },
    });
    const first = await graduateIdea(deps, made.id);
    assert.equal(first.workspaceId, null);
    assert.match(first.error!, /did not open.*herdr socket not found.*Graduate again/);
    assert.equal(getStoredIdea(made.id)?.graduatedTo?.workspaceId, null);
    assert.equal(previewGraduation(deps, made.id).ready, true);
    assert.equal(calls.sent.length, 0);
    up = true;
    const second = await graduateIdea(deps, made.id);
    assert.equal(second.workspaceId, 'wR');
    assert.equal(second.root, path.join(t.projects, 'retry-me'));
    assert.equal(calls.sent.length, 1);
    assert.equal(calls.cards.length, 1);
    assert.equal(git(second.root, 'log', '--format=%s').split('\n').filter((s) => s === GRADUATE_COMMIT).length, 1);
  });

  it('a repo already open as a Workspace (409) is used as it is', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Open Already');
    const { deps, calls } = fakeDeps(t, {
      openWorkspace: async () => {
        throw new RootError(409, 'That repo is already open.', 'wOpen');
      },
    });
    const out = await graduateIdea(deps, made.id);
    assert.equal(out.workspaceId, 'wOpen');
    assert.equal(calls.sent[0]!.workspaceId, 'wOpen');
  });

  it('refuses a repo that is not on main, before anything moves', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Side Branch');
    git(made.root, 'checkout', '-q', '-b', 'experiment');
    const { deps } = fakeDeps(t);
    await assert.rejects(graduateIdea(deps, made.id), /on experiment, not main/);
    assert.ok(fs.existsSync(path.join(t.dir, made.id, 'IDEA.md')));
  });

  it('ideaTabs: the planning agent and Codex job tabs of that idea only', () => {
    const snap = {
      panes: [
        { pane_id: 'p1', tab_id: 't1', workspace_id: 'wI', tokens: { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_TOKEN]: 'plant-pal' } },
        { pane_id: 'p2', tab_id: 't2', workspace_id: 'wI', tokens: { [ROLE_TOKEN]: IDEAS_ROLE, shephrd_idea_job: 'plant-pal' } },
        { pane_id: 'p3', tab_id: 't3', workspace_id: 'wI', tokens: { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_TOKEN]: 'other' } },
        { pane_id: 'p4', tab_id: 't4', workspace_id: 'wI', tokens: { [ROLE_TOKEN]: IDEAS_ROLE } },
      ],
      agents: [],
    } as unknown as Pick<HerdrSnapshot, 'panes' | 'agents'>;
    assert.deepEqual(ideaTabs(snap, 'plant-pal').sort(), ['t1', 't2']);
  });

  it('the brief names the chosen brand and falls back to the default paths', () => {
    const brief = workspaceBrief(
      {
        id: 'x',
        name: 'X',
        pitch: 'P',
        root: '/r',
        items: [],
        done: 4,
        brandOptions: [{ n: 2, name: 'Sprout', tagline: 'Water less, worry less', logoUrl: null, palette: [{ name: 'Leaf', hex: '#2f7d32' }] }],
        brandChoice: 2,
        createdAt: '',
        updatedAt: '',
      },
      '/Users/me/Documents/code/x',
    );
    assert.match(brief, /option 2, "Sprout" — Water less, worry less \(palette Leaf #2f7d32\)/);
    assert.match(brief, /`docs\/PRD\.md`/);
    assert.match(brief, /gh repo create <owner>\/x --private/);
  });

  it('routes: GET and POST /ideas/:id/graduate', async () => {
    const t = tempHome();
    const made = await fixtureIdea(t.dir, 'Over Http');
    const half = await fixtureIdea(t.dir, 'Not Yet', 2);
    const { deps } = fakeDeps(t);
    const app = express();
    app.use(express.json());
    const pipeline = new IdeaPipeline({} as never);
    app.use('/api', ideasRouter({} as never, { pipeline, graduate: deps }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      const pre = await fetch(`${base}/ideas/${made.id}/graduate`).then((r) => r.json());
      assert.equal(pre.ready, true);
      const no = await fetch(`${base}/ideas/${half.id}/graduate`, { method: 'POST' });
      assert.equal(no.status, 409);
      const ok = await fetch(`${base}/ideas/${made.id}/graduate`, { method: 'POST' });
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as GraduateIdeaResult;
      assert.equal(body.workspaceId, 'wNew');
      const missing = await fetch(`${base}/ideas/nope/graduate`);
      assert.equal(missing.status, 404);
    } finally {
      server.close();
    }
  });

  it('updateStoredIdea keeps graduatedIdea across later patches', () => {
    updateStoredIdea('keep-me', { graduatedTo: { workspaceId: null, root: '/r', at: 'now' }, graduatedIdea: { id: 'keep-me', name: 'K', pitch: '', root: '/r', items: [], done: 4, createdAt: '', updatedAt: '' } });
    updateStoredIdea('keep-me', { graduatedTo: { workspaceId: 'w', root: '/r', at: 'now' } });
    assert.equal(getStoredIdea('keep-me')?.graduatedIdea?.name, 'K');
  });
});
