import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { Idea } from '@shephrd/shared';
import type { HerdrSnapshot } from '../herdr/types.ts';

// store/db.ts and config.ts read SHEPHRD_DATA_DIR at import, and `npm test` gives every test file the same one. The
// ideas list includes note ideas and graduated records from the store, so other files' ideas (graduate.test.ts,
// fixes.test.ts) would show up here: point this file at its own fresh data dir before importing anything that opens it.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideas-test-'));
process.env.SHEPHRD_DATA_DIR = dataDir;
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const { audit } = await import('../audit.ts');
const { IDEA_TOKEN, IDEAS_ROLE, ROLE_TOKEN, ideaAgentPanes, ideasWorkspaceIds } = await import('../herdr/model.ts');
const { createIdea, freeSlug, nameFromDescription, pitchFromDescription, readNewIdea, slugify } = await import('./create.ts');
const { IDEA_ITEMS, hasLanding, itemsOf, newIdeaMd, parseIdeaMd, pathOfLine, setChecked } = await import('./idea-md.ts');
const { IdeaError, IdeasHome, buildIdea, ideaFile, ideaRoot, ideasHome, outputOf, resolveIdeasDir, scanIdeas } = await import('./home.ts');
const { ideasRouter } = await import('./routes.ts');
const { getStoredIdea, updateStoredIdea } = await import('./store.ts');
const { firstMessage, ideaBrief } = await import('./agent.ts');

/** Shaped like the agent-written IDEA.md of the real `streamer-reaction-extension` idea (PRD done). */
const AGENT_WRITTEN = `# Streamer Reaction — idea

**Pitch:** A Chrome extension that drops an AI streamer facecam onto any page and has an original persona react to it for 3–5 minutes while the page scrolls in sync.

**Status:** idea

## Graduation checklist

An idea graduates to a Workspace only when all four are checked.

- [x] PRD: [docs/PLAN.md](docs/PLAN.md) covers it (split into docs/PRD.md if needed)
- [ ] User flows (docs/FLOWS.md)
- [ ] Breakdown of all screens (docs/SCREENS.md)
- [ ] Logos and branding (design/brand/)

## Notes

Anything else the agent wrote stays exactly as it is.
`;

/** A temp "home" with an ideas folder inside it (tests never touch the real one). */
function tempHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideas-home-')));
  const dir = path.join(home, 'Documents', 'code', 'expeiremnts');
  fs.mkdirSync(dir, { recursive: true });
  return { home, dir };
}

function writeIdea(dir: string, id: string, md: string) {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'IDEA.md'), md);
}

describe('IDEA.md', () => {
  it('parses an agent-written IDEA.md: name without "— idea", the **Pitch:** line, PRD done with its path', () => {
    const p = parseIdeaMd(AGENT_WRITTEN, 'streamer-reaction-extension');
    assert.equal(p.name, 'Streamer Reaction');
    assert.match(p.pitch, /^A Chrome extension that drops an AI streamer facecam/);
    assert.deepEqual(
      IDEA_ITEMS.map((s) => [s.id, p.items[s.id].checked, p.items[s.id].path]),
      [
        ['research', false, 'research/RESEARCH.md'],
        ['prd', true, 'docs/PLAN.md'],
        ['flows', false, 'docs/FLOWS.md'],
        ['screens', false, 'docs/SCREENS.md'],
        ['landing', false, 'landing/'],
        ['brand', false, 'design/brand/'],
      ],
    );
    // Written before Research and Landing page existed: it has its four items only.
    assert.deepEqual(itemsOf(p).map((s) => s.id), ['prd', 'flows', 'screens', 'brand']);
    assert.equal(hasLanding(p), false);
  });

  it("a new idea's IDEA.md has all six items in order; a line that mentions research stays the PRD's on an older idea", () => {
    const md = newIdeaMd('Tiny CRM', 'A CRM for one.');
    assert.match(md, /- \[ \] Research — research\/RESEARCH\.md\n- \[ \] PRD — docs\/PRD\.md\n- \[ \] User flows — docs\/FLOWS\.md\n- \[ \] Screens — docs\/SCREENS\.md\n- \[ \] Landing page — landing\/\n- \[ \] Brand & design system — design\/brand\//);
    const own = parseIdeaMd(md, 'tiny-crm');
    assert.deepEqual(itemsOf(own).map((s) => s.id), ['research', 'prd', 'flows', 'screens', 'landing', 'brand']);
    assert.equal(hasLanding(own), true);
    const older = parseIdeaMd('# X\n\n- [x] PRD (from user research) — docs/PRD.md\n- [ ] Logo & branding — design/brand/\n', 'x');
    assert.equal(older.items.prd.checked, true);
    assert.equal(older.items.research.line, null);
    assert.deepEqual(itemsOf(older).map((s) => s.id), ['prd', 'flows', 'screens', 'brand']);
  });

  it("parses Shephrd's own format, a ## Pitch section, and falls back to the folder name and defaults", () => {
    const own = parseIdeaMd(newIdeaMd('Tiny CRM', 'A CRM for one.'), 'tiny-crm');
    assert.equal(own.name, 'Tiny CRM');
    assert.equal(own.pitch, 'A CRM for one.');
    assert.ok(IDEA_ITEMS.every((s) => !own.items[s.id].checked && own.items[s.id].path === s.path));
    const pitched = parseIdeaMd('Some intro\n\n## Pitch\n\nThe real\npitch.\n\n- [X] Product requirements — `docs/REQ.md`\n', 'folder');
    assert.equal(pitched.name, 'folder');
    assert.equal(pitched.pitch, 'The real pitch.');
    assert.equal(pitched.items.prd.checked, true);
    assert.equal(pitched.items.prd.path, 'docs/REQ.md');
    assert.equal(pitched.items.flows.line, null, 'a missing item is unchecked');
  });

  it('never takes a path that leaves the idea', () => {
    assert.equal(pathOfLine('PRD — [x](../../etc/passwd)'), null);
    assert.equal(pathOfLine('PRD — /etc/passwd.md'), null);
    assert.equal(pathOfLine('PRD (https://example.com/a.md)'), null);
    assert.equal(pathOfLine('PRD — .secret/PRD.md'), null);
    assert.equal(pathOfLine('PRD — docs/PRD.md'), 'docs/PRD.md');
  });

  it('write-back changes only the checkbox it owns, byte for byte', () => {
    const out = setChecked(AGENT_WRITTEN, 'flows', true);
    assert.equal(out, AGENT_WRITTEN.replace('- [ ] User flows', '- [x] User flows'));
    assert.equal(setChecked(out, 'flows', false), AGENT_WRITTEN);
    assert.equal(setChecked(AGENT_WRITTEN, 'prd', true), AGENT_WRITTEN, 'already checked: unchanged');
    const crlf = AGENT_WRITTEN.replace(/\n/g, '\r\n');
    assert.equal(setChecked(crlf, 'brand', true), crlf.replace('- [ ] Logos', '- [x] Logos'));
  });

  it('write-back adds a missing item after the last checklist line, or a Checklist section', () => {
    const partial = '# X\n\npitch\n\n- [ ] PRD — docs/PRD.md\n\ntail\n';
    assert.equal(setChecked(partial, 'brand', true), '# X\n\npitch\n\n- [ ] PRD — docs/PRD.md\n- [x] Brand & design system — design/brand/\n\ntail\n');
    assert.equal(setChecked('# X\n\npitch\n', 'screens', false), '# X\n\npitch\n\n## Checklist\n- [ ] Screens — docs/SCREENS.md\n');
  });
});

describe('ideas home', () => {
  let home: string;
  let dir: string;
  before(() => {
    ({ home, dir } = tempHome());
    writeIdea(dir, 'streamer-reaction-extension', AGENT_WRITTEN);
    fs.mkdirSync(path.join(dir, 'streamer-reaction-extension', 'docs'));
    fs.writeFileSync(path.join(dir, 'streamer-reaction-extension', 'docs', 'PLAN.md'), '# Plan\n');
    fs.mkdirSync(path.join(dir, 'streamer-reaction-extension', 'design', 'brand', 'option-1'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'streamer-reaction-extension', 'design', 'brand', 'option-1', 'logo.png'), 'png');
    fs.writeFileSync(path.join(dir, 'streamer-reaction-extension', 'design', 'brand', '.DS_Store'), '');
    // Unrelated things in the ideas folder: a repo without IDEA.md, a loose file, a dot folder, a symlinked idea.
    fs.mkdirSync(path.join(dir, 'utkarsh-portfolio', '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'jaipur-food-itinerary.md'), '# food');
    writeIdea(dir, '.hidden', '# Hidden\n');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideas-outside-'));
    fs.writeFileSync(path.join(outside, 'IDEA.md'), '# Outside\n');
    fs.symlinkSync(outside, path.join(dir, 'linked-idea'));
    ideasHome.configure({ dir: () => dir, home, agentPanes: () => new Map() });
  });

  it('lists only direct child folders with an IDEA.md', () => {
    assert.deepEqual(scanIdeas(dir), ['streamer-reaction-extension']);
    assert.equal(ideaRoot(dir, 'linked-idea'), null, 'a symlinked folder is never an idea');
    assert.equal(ideaRoot(dir, '../expeiremnts'), null);
    assert.equal(ideaRoot(dir, 'utkarsh-portfolio'), null);
  });

  it('an agent-written IDEA.md with its PRD checked shows done: 1, its files and its logo', () => {
    const [idea] = ideasHome.list();
    assert.ok(idea);
    assert.equal(idea.id, 'streamer-reaction-extension');
    assert.equal(idea.name, 'Streamer Reaction');
    assert.equal(idea.done, 1);
    assert.deepEqual(idea.items.map((i) => i.status), ['done', 'todo', 'todo', 'todo']);
    assert.deepEqual(idea.items.map((i) => i.label), ['PRD', 'User flows', 'Screens', 'Logo & branding']);
    assert.deepEqual(idea.items[0]!.files, ['docs/PLAN.md']);
    assert.deepEqual(idea.items[3]!.files, ['design/brand/option-1/logo.png'], 'no dotfiles');
    assert.deepEqual(idea.items[3]!.media, ['/api/ideas/streamer-reaction-extension/files/design/brand/option-1/logo.png']);
    assert.equal(idea.agentPaneId, null);
    assert.ok(!Number.isNaN(Date.parse(idea.createdAt)) && !Number.isNaN(Date.parse(idea.updatedAt)));
  });

  it('stored run state shows on items not done; IDEA.md wins for done', () => {
    updateStoredIdea('streamer-reaction-extension', { items: { prd: { status: 'working' }, screens: { status: 'review', artifactId: 'art-0123456789ab', progress: { done: 3, total: 8 } } }, brandChoice: 2 });
    const idea = ideasHome.get('streamer-reaction-extension')!;
    assert.equal(idea.items[0]!.status, 'done');
    assert.equal(idea.items[2]!.status, 'review');
    assert.equal(idea.items[2]!.artifactId, 'art-0123456789ab');
    assert.deepEqual(idea.items[2]!.progress, { done: 3, total: 8 });
    assert.equal(idea.brandChoice, 2);
    assert.equal(getStoredIdea('streamer-reaction-extension')!.items?.prd?.status, 'working');
  });

  it('agentPaneId is only a live pane', () => {
    const h = new IdeasHome({ dir: () => dir, home, agentPanes: () => new Map([['streamer-reaction-extension', 'wI:p2']]) });
    assert.equal(h.get('streamer-reaction-extension')!.agentPaneId, 'wI:p2');
    updateStoredIdea('streamer-reaction-extension', { agentPaneId: 'wI:p9' });
    assert.equal(ideasHome.get('streamer-reaction-extension')!.agentPaneId, null, 'a stored pane that is gone is not the agent');
  });

  it('emits `ideas` when IDEA.md changes on disk', () => {
    const h = new IdeasHome({ dir: () => dir, home, agentPanes: () => new Map() });
    const seen: Idea[][] = [];
    h.on('ideas', (l: Idea[]) => seen.push(l));
    h.check();
    const n = seen.length;
    h.check();
    assert.equal(seen.length, n, 'nothing changed: nothing emitted');
    const md = path.join(dir, 'streamer-reaction-extension', 'IDEA.md');
    fs.writeFileSync(md, setChecked(fs.readFileSync(md, 'utf8'), 'flows', true));
    h.check();
    assert.equal(seen.length, n + 1);
    assert.equal(seen.at(-1)![0]!.done, 2);
    fs.writeFileSync(md, AGENT_WRITTEN);
  });

  it('the ideas folder must be inside home', () => {
    assert.equal(resolveIdeasDir(dir, home), dir);
    assert.throws(() => resolveIdeasDir(os.tmpdir(), home), IdeaError);
    assert.throws(() => resolveIdeasDir('relative/path', home), IdeaError);
    assert.equal(resolveIdeasDir(path.join(home, 'not-yet'), home), null, 'missing but inside home: made on first idea');
  });

  it('files: images and Markdown inside the idea only', () => {
    const root = ideaRoot(dir, 'streamer-reaction-extension')!;
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'txt');
    fs.symlinkSync('/etc/hosts', path.join(root, 'docs', 'hosts.md'));
    assert.equal(ideaFile(root, 'docs/PLAN.md'), path.join(root, 'docs', 'PLAN.md'));
    assert.equal(ideaFile(root, 'design/brand/option-1/logo.png'), path.join(root, 'design', 'brand', 'option-1', 'logo.png'));
    for (const bad of ['../streamer-reaction-extension/IDEA.md', 'docs/../IDEA.md', '.env', 'docs/.hidden.md', 'notes.txt', 'docs/hosts.md', '', 'docs', 'docs//PLAN.md', 'docs\\PLAN.md']) {
      assert.equal(ideaFile(root, bad), null, bad);
    }
  });
});

describe('new ideas', () => {
  let home: string;
  let dir: string;
  before(() => {
    ({ home, dir } = tempHome());
  });

  it('slugs are [a-z0-9-], 1–48 characters, and never collide', () => {
    assert.equal(slugify('Streamer Reaction: AI facecam!'), 'streamer-reaction-ai-facecam');
    assert.equal(slugify('../../etc/passwd'), 'etc-passwd');
    assert.equal(slugify('Café ☕'), 'cafe');
    assert.equal(slugify('???'), 'idea');
    assert.ok(slugify('x'.repeat(100)).length <= 48);
    fs.mkdirSync(path.join(dir, 'taken'));
    fs.writeFileSync(path.join(dir, 'taken-2'), '');
    assert.equal(freeSlug(dir, 'taken'), 'taken-3');
    const long = 'a'.repeat(48);
    fs.mkdirSync(path.join(dir, long));
    assert.equal(freeSlug(dir, long), `${'a'.repeat(46)}-2`);
  });

  it('names and pitches come from the description', () => {
    assert.equal(nameFromDescription('# A habit tracker for dogs. It barks.\n\nMore'), 'Habit tracker for dogs');
    assert.equal(pitchFromDescription('First line\nsame paragraph\n\nSecond paragraph'), 'First line same paragraph');
  });

  it('refuses bad requests', () => {
    assert.throws(() => readNewIdea({}), IdeaError);
    assert.throws(() => readNewIdea({ description: '  ' }), IdeaError);
    for (const name of ['../escape', 'a/b', 'a\\b', 'nul\0', 7]) assert.throws(() => readNewIdea({ description: 'd', name }), IdeaError, String(name));
    assert.deepEqual(readNewIdea({ description: ' d ', name: ' My idea ' }), { description: 'd', name: 'My idea', attachments: undefined });
  });

  it('makes the folder, a git repo with no commit, IDEA.md and the brief', async () => {
    const att = path.join(home, 'shot.png');
    fs.writeFileSync(att, 'png');
    const made = await createIdea(dir, { description: 'Pet sitter marketplace\n\nFor busy owners.', name: null }, [att]);
    assert.equal(made.id, 'pet-sitter-marketplace');
    assert.equal(made.root, path.join(dir, 'pet-sitter-marketplace'));
    const md = fs.readFileSync(path.join(made.root, 'IDEA.md'), 'utf8');
    assert.equal(md, newIdeaMd('Pet sitter marketplace', 'Pet sitter marketplace'));
    assert.match(fs.readFileSync(path.join(made.root, 'docs/brief/DESCRIPTION.md'), 'utf8'), /For busy owners\.[\s\S]*attachment-1\.png/);
    assert.ok(fs.existsSync(path.join(made.root, 'docs/brief/attachment-1.png')));
    assert.equal(execFileSync('git', ['-C', made.root, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8' }).trim(), 'main');
    assert.throws(() => execFileSync('git', ['-C', made.root, 'rev-parse', '--verify', '--quiet', 'HEAD'], { stdio: 'ignore' }), 'no commit');
    const again = await createIdea(dir, { description: 'Pet sitter marketplace', name: null });
    assert.equal(again.id, 'pet-sitter-marketplace-2');
    assert.ok(getStoredIdea(made.id)?.createdAt);
  });

  it('a symlink with the slug name is taken, never followed', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideas-escape-'));
    fs.symlinkSync(outside, path.join(dir, 'escape'));
    const made = await createIdea(dir, { description: 'x', name: 'Escape' });
    assert.equal(made.id, 'escape-2');
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it('briefs the planning agent with the checklist, to run it unattended', () => {
    const b = ideaBrief({ id: 'pet', name: 'Pet' });
    for (const s of IDEA_ITEMS) assert.ok(b.includes(s.path), s.path);
    assert.match(b, /Never check an item/);
    assert.match(b, /no approvals/);
    assert.match(b, /Do not ask the user questions/);
    assert.match(b, /Decisions & assumptions/);
    assert.doesNotMatch(b, /ask only what you need|approves it|Talk with the user here first/);
    assert.doesNotMatch(ideaBrief({ id: 'pet', name: 'Pet' }, { started: true }), /Ask the user/);
    assert.match(firstMessage({ id: 'pet', name: 'Pet' }, 'Pets!'), /^A new idea, "Pet":\n\nPets!/);
  });
});

describe('the Ideas herdr workspace', () => {
  const snap = {
    version: '0.8',
    protocol: 19,
    workspaces: [
      { workspace_id: 'w1', label: 'shephrd', number: 1, agent_status: 'idle', tab_count: 1, pane_count: 1 },
      { workspace_id: 'wI', label: 'Ideas', number: 2, agent_status: 'idle', tab_count: 2, pane_count: 2 },
    ],
    tabs: [
      { tab_id: 'w1:t1', workspace_id: 'w1', label: 'x', number: 1, agent_status: 'idle', pane_count: 1 },
      { tab_id: 'wI:t1', workspace_id: 'wI', label: 'Ideas', number: 1, agent_status: 'idle', pane_count: 1 },
      { tab_id: 'wI:t2', workspace_id: 'wI', label: 'Pet', number: 2, agent_status: 'idle', pane_count: 1 },
    ],
    panes: [
      { pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', cwd: '/r', agent_status: 'idle' },
      { pane_id: 'wI:p1', tab_id: 'wI:t1', workspace_id: 'wI', cwd: '/ideas', agent_status: 'idle', tokens: { [ROLE_TOKEN]: IDEAS_ROLE } },
      { pane_id: 'wI:p2', tab_id: 'wI:t2', workspace_id: 'wI', cwd: '/ideas/pet', agent_status: 'idle', tokens: { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_TOKEN]: 'pet' } },
    ],
    layouts: [],
    agents: [
      { agent: 'claude', agent_status: 'idle', cwd: '/r', pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1' },
      { agent: 'claude', agent_status: 'idle', cwd: '/ideas/pet', pane_id: 'wI:p2', tab_id: 'wI:t2', workspace_id: 'wI' },
    ],
  } as unknown as HerdrSnapshot;

  it('is found by its stamps, and each idea agent by `shephrd_idea`', () => {
    assert.deepEqual([...ideasWorkspaceIds(snap)], ['wI']);
    assert.deepEqual([...ideaAgentPanes(snap)], [['pet', 'wI:p2']]);
  });

  it('does not fail the audit: neither an unshown workspace nor a missing agent', () => {
    const state = { herdrConnected: true, herdrVersion: '0.8', laya: {} as never, updatedAt: 0, workspaces: [{ id: 'w1', orchestrators: [{ id: 'w1:t1', name: 'x', agents: [{ paneId: 'w1:p1' }], spawned: [] }] }] } as never;
    const a = audit(snap, state, () => 'ok');
    assert.deepEqual(a.missing, []);
    assert.ok(a.ok, a.notes.join('; '));
    assert.deepEqual(a.ideas, { workspaces: 1, agents: 1 });
  });
});

describe('ideas routes', () => {
  let base = '';
  let server: ReturnType<express.Express['listen']>;
  let dir: string;
  before(async () => {
    const t = tempHome();
    dir = t.dir;
    writeIdea(dir, 'streamer-reaction-extension', AGENT_WRITTEN);
    fs.mkdirSync(path.join(dir, 'streamer-reaction-extension', 'docs'));
    fs.writeFileSync(path.join(dir, 'streamer-reaction-extension', 'docs', 'PLAN.md'), '# Plan\n');
    fs.writeFileSync(path.join(dir, 'streamer-reaction-extension', '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(dir, 'secret.md'), 'not an idea file');
    ideasHome.configure({ dir: () => dir, home: t.home, agentPanes: () => new Map() });
    const app = express();
    app.use(express.json());
    app.use('/api', ideasRouter({ content: async () => null, sync: async () => {} } as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(() => server.close());

  it('GET /ideas and /ideas/:id', async () => {
    const list = (await (await fetch(`${base}/ideas`)).json()) as Idea[];
    assert.deepEqual(list.map((i) => [i.id, i.done]), [['streamer-reaction-extension', 1]]);
    assert.equal((await fetch(`${base}/ideas/streamer-reaction-extension`)).status, 200);
    assert.equal((await fetch(`${base}/ideas/nope`)).status, 404);
    assert.equal((await fetch(`${base}/ideas/..`)).status, 404);
  });

  it('GET /ideas/:id/files serves images and Markdown inside the idea, nothing else', async () => {
    const ok = await fetch(`${base}/ideas/streamer-reaction-extension/files/docs/PLAN.md`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '# Plan\n');
    assert.match(ok.headers.get('content-type') ?? '', /text\/markdown/);
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    for (const p of ['IDEA.md/../.env', '.env', '%2e%2e/secret.md', '..%2fsecret.md', 'docs/%2e%2e/%2e%2e/secret.md']) {
      const r = await fetch(`${base}/ideas/streamer-reaction-extension/files/${p}`);
      assert.equal(r.status, 404, p);
    }
  });

  it('chat and messages need a running planning agent', async () => {
    assert.equal((await fetch(`${base}/ideas/streamer-reaction-extension/chat`)).status, 404);
    const r = await fetch(`${base}/ideas/streamer-reaction-extension/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hi' }) });
    assert.equal(r.status, 404);
  });

  it('POST /ideas refuses a bad request before touching the folder', async () => {
    const before = fs.readdirSync(dir).sort();
    for (const body of [{}, { description: 'x', name: '../up' }, { description: 'x', attachments: ['/etc/hosts'] }]) {
      const r = await fetch(`${base}/ideas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  });

  it('a folder is built straight from disk (buildIdea)', () => {
    const root = ideaRoot(dir, 'streamer-reaction-extension')!;
    assert.equal(buildIdea(root, 'streamer-reaction-extension', null, null).done, 1);
  });

  it('an item carries where its run began and the one file it produced (stage links)', () => {
    const root = ideaRoot(dir, 'streamer-reaction-extension')!;
    const started = Date.parse('2026-12-16T18:40:03.000Z');
    const stored = { id: 'streamer-reaction-extension', updatedAt: started, items: { prd: { paneId: 'wI:p3', startedAt: started }, brand: { paneId: 'cx-logos', startedAt: started, phase: 'logos' as const } } };
    const idea = buildIdea(root, 'streamer-reaction-extension', stored, 'wI:p3');
    const prd = idea.items.find((i) => i.id === 'prd')!;
    // IDEA.md names docs/PLAN.md for the PRD: the override is the output, not the default docs/PRD.md.
    assert.equal(prd.output, 'docs/PLAN.md');
    assert.equal(prd.startedAt, '2026-12-16T18:40:03.000Z');
    assert.equal(prd.paneId, 'wI:p3');
    assert.equal(prd.agent, 'planning');
    const brand = idea.items.find((i) => i.id === 'brand')!;
    assert.equal(brand.agent, 'codex', "the brand's older logos step runs in a Codex tab");
    assert.equal(brand.output, null, 'no DESIGN.md or CHOSEN.md yet');
    // An item that never ran has no pane, no start and no agent; a deleted file leaves no output.
    const flows = idea.items.find((i) => i.id === 'flows')!;
    assert.deepEqual([flows.paneId, flows.startedAt, flows.agent, flows.output], [null, null, null, null]);
    fs.rmSync(path.join(root, 'docs', 'PLAN.md'));
    try {
      assert.equal(buildIdea(root, 'streamer-reaction-extension', stored, 'wI:p3').items.find((i) => i.id === 'prd')!.output, null);
    } finally {
      fs.writeFileSync(path.join(root, 'docs', 'PLAN.md'), '# Plan\n');
    }
  });

  it('outputOf picks the doc, the landing page\'s LANDING.md, and the brand\'s DESIGN.md before CHOSEN.md', () => {
    assert.equal(outputOf({ id: 'research' }, 'research/RESEARCH.md', ['research/RESEARCH.md']), 'research/RESEARCH.md');
    assert.equal(outputOf({ id: 'landing', outputs: ['LANDING.md', 'shots/'] }, 'landing/', ['landing/LANDING.md', 'landing/shots/desktop.png']), 'landing/LANDING.md');
    assert.equal(outputOf({ id: 'brand' }, 'design/brand/', ['design/brand/CHOSEN.md', 'design/brand/DESIGN.md']), 'design/brand/DESIGN.md');
    assert.equal(outputOf({ id: 'brand' }, 'design/brand/', ['design/brand/CHOSEN.md']), 'design/brand/CHOSEN.md');
    assert.equal(outputOf({ id: 'brand' }, 'design/brand/', []), null);
  });
});
