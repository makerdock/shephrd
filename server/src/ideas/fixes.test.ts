/**
 * #96, the fixes from the Ideas end-to-end run, over a fake herdr (a Unix socket speaking herdr's JSON lines): a new
 * idea starts its checklist with its agent, Shephrd answers Codex's startup screens on an idea's own panes only, and the
 * hidden `Ideas` herdr workspace never shows as a Workspace. The socket path is set before anything reads `config`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const SOCK = path.join(fs.realpathSync(os.tmpdir()), `shephrd-fake-herdr-${process.pid}.sock`);
process.env.HERDR_SOCKET_PATH = SOCK;

const { default: express } = await import('express');
const { IDEA_TOKEN, IDEAS_ROLE, ROLE_TOKEN, ideaAgentPanes } = await import('../herdr/model.ts');
const { IDEA_JOB_TOKEN, acceptIdeaFolderTrust, isIdeaPane } = await import('./agent.ts');
const { ideasHome } = await import('./home.ts');
const { newIdeaMd } = await import('./idea-md.ts');
const { ideasRouter } = await import('./routes.ts');
const { getStoredIdea } = await import('./store.ts');
const { Fleet } = await import('../fleet.ts');
const { audit } = await import('../audit.ts');

// ---- The fake herdr ----------------------------------------------------------------------------

interface FakePane {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  cwd: string;
  tokens: Record<string, string>;
  agent: string | null;
  screen: string;
}

class FakeHerdr {
  workspaces: { workspace_id: string; label: string }[] = [];
  tabs: { tab_id: string; workspace_id: string; label: string }[] = [];
  panes: FakePane[] = [];
  calls: { method: string; params: Record<string, unknown> }[] = [];
  private n = 0;
  private server: net.Server;

  constructor() {
    this.server = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id: string; method: string; params: Record<string, unknown> };
          this.calls.push({ method: msg.method, params: msg.params });
          let out: unknown;
          try {
            out = { id: msg.id, result: this.handle(msg.method, msg.params) };
          } catch (err) {
            out = { id: msg.id, error: { code: 'not_found', message: (err as Error).message } };
          }
          sock.write(JSON.stringify(out) + '\n');
        }
      });
      sock.on('error', () => {});
    });
  }

  listen() {
    fs.rmSync(SOCK, { force: true });
    return new Promise<void>((r) => this.server.listen(SOCK, () => r()));
  }

  close() {
    this.server.close();
    fs.rmSync(SOCK, { force: true });
  }

  pane(id: string): FakePane {
    const p = this.panes.find((x) => x.pane_id === id);
    if (!p) throw new Error(`no pane ${id}`);
    return p;
  }

  addTab(workspaceId: string, cwd: string, label: string, tokens: Record<string, string> = {}, agent: string | null = null): FakePane {
    const tab = { tab_id: `${workspaceId}:t${++this.n}`, workspace_id: workspaceId, label };
    this.tabs.push(tab);
    const pane = { pane_id: `${workspaceId}:p${this.n}`, tab_id: tab.tab_id, workspace_id: workspaceId, cwd, tokens, agent, screen: '$ ' };
    this.panes.push(pane);
    return pane;
  }

  snapshot() {
    const status = (p: FakePane) => (p.agent ? 'idle' : 'unknown');
    return {
      version: '0.8.0',
      protocol: 19,
      workspaces: this.workspaces.map((w, i) => ({ ...w, number: i + 1, agent_status: 'idle', tab_count: this.tabs.filter((t) => t.workspace_id === w.workspace_id).length, pane_count: 1, worktree: null })),
      tabs: this.tabs.map((t, i) => ({ ...t, number: i + 1, agent_status: 'idle', pane_count: 1 })),
      panes: this.panes.map((p) => ({ pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id, cwd: p.cwd, agent_status: status(p), tokens: p.tokens })),
      layouts: [],
      agents: this.panes.filter((p) => p.agent).map((p) => ({ agent: p.agent, agent_status: 'idle', cwd: p.cwd, pane_id: p.pane_id, tab_id: p.tab_id, workspace_id: p.workspace_id, tokens: p.tokens, name: p.agent })),
    };
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'session.snapshot':
        return { snapshot: this.snapshot() };
      case 'workspace.create': {
        const id = `w${++this.n}`;
        this.workspaces.push({ workspace_id: id, label: String(params.label ?? '') });
        this.addTab(id, String(params.cwd), String(params.label ?? ''));
        return { workspace: { workspace_id: id } };
      }
      case 'tab.create': {
        const pane = this.addTab(String(params.workspace_id), String(params.cwd), String(params.label ?? ''));
        return { tab: { tab_id: pane.tab_id }, root_pane: { pane_id: pane.pane_id } };
      }
      case 'pane.report_metadata': {
        const p = this.pane(String(params.pane_id));
        p.tokens = { ...p.tokens, ...(params.tokens as Record<string, string>) };
        return {};
      }
      case 'agent.start':
        this.pane(String(params.pane_id)).agent = String(params.kind);
        return {};
      case 'agent.get': {
        const p = this.pane(String(params.target));
        return { agent: { agent: p.agent, interactive_ready: !!p.agent, agent_status: p.agent ? 'idle' : 'unknown' } };
      }
      case 'pane.read':
        return { read: { text: this.pane(String(params.pane_id)).screen } };
      case 'agent.prompt':
      case 'pane.send_keys':
        this.pane(String(params.target ?? params.pane_id));
        return {};
      case 'tab.close':
        this.panes = this.panes.filter((p) => p.tab_id !== params.tab_id);
        this.tabs = this.tabs.filter((t) => t.tab_id !== params.tab_id);
        return {};
      default:
        return {};
    }
  }

  keysTo(paneId: string): string[][] {
    return this.calls.filter((c) => c.method === 'pane.send_keys' && c.params.pane_id === paneId).map((c) => c.params.keys as string[]);
  }
}

const until = async (what: string, ok: () => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

/** A temp "home" with an ideas folder inside it (tests never touch the real one). */
function tempHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-ideas-96-')));
  const dir = path.join(home, 'Documents', 'code', 'expeiremnts');
  fs.mkdirSync(dir, { recursive: true });
  return { home, dir };
}

// Codex 0.160's startup screens, as captured in the end-to-end run (#96).
const CODEX_TRUST = `
  Folder access

  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.
  Folder settings can run code automatically, even without a model request. Continue only if you trust these files.

› 1. Trust and continue
  2. Quit

  enter confirm · esc skip
${'\n'.repeat(10)}`;
const CODEX_HOOKS = `
  Hooks need review
  4 hooks are new or changed. Hooks can run outside the sandbox after you trust them.

› 1. Review hooks
  2. Trust all and continue
  3. Continue without trusting (hooks won't run)

  enter confirm · esc skip
${'\n'.repeat(10)}`;

const herdr = new FakeHerdr();
before(() => herdr.listen());
after(() => herdr.close());

describe('#96 a new idea starts its checklist', () => {
  let base = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  before(async () => {
    const t = tempHome();
    ideasHome.configure({ dir: () => t.dir, home: t.home, agentPanes: () => ideaAgentPanes(herdr.snapshot() as never) });
    const app = express();
    app.use(express.json());
    const fleet = { sync: async () => {}, content: async () => null, snapshot: null, emit: () => true };
    app.use('/api', ideasRouter(fleet as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(() => server.close());

  it('POST /api/ideas: Research (the first step) runs on the new agent, in its first message, with no second prompt', async () => {
    const res = await fetch(`${base}/ideas`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: 'Pebble journal. A pocket journal of one line a day.' }) });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { idea: { id: string; agentPaneId: string | null }; agentError: string | null };
    assert.equal(out.agentError, null);
    const pane = herdr.panes.find((p) => p.tokens[IDEA_TOKEN] === out.idea.id)!;
    assert.ok(pane, 'the planning agent pane is stamped with the idea');
    // Recorded running on that agent before the agent has even been briefed. The PRD waits for it.
    const research = getStoredIdea(out.idea.id)?.items?.research;
    assert.equal(research?.status, 'working');
    assert.equal(research?.paneId, pane.pane_id);
    assert.equal(getStoredIdea(out.idea.id)?.items?.prd?.status ?? null, null);
    await until('the first message', () => herdr.calls.some((c) => c.method === 'agent.prompt' && c.params.target === pane.pane_id));
    const prompts = herdr.calls.filter((c) => c.method === 'agent.prompt' && c.params.target === pane.pane_id).map((c) => String(c.params.text));
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!, /^A new idea, "Pebble journal":/);
    assert.match(prompts[0]!, /Shephrd has already started the first checklist item/);
    assert.match(prompts[0]!, /\[Shephrd · Pebble journal · Research\] Before any PRD, research this idea and write it up in `research\/RESEARCH\.md`/);
    // `POST /pipeline` now has nothing to start.
    const again = await fetch(`${base}/ideas/${out.idea.id}/pipeline`, { method: 'POST' });
    assert.equal(again.status, 409);
  });
});

describe('#96 Codex startup screens on idea panes', () => {
  let dir = '';
  let root = '';
  before(() => {
    const t = tempHome();
    dir = t.dir;
    root = path.join(dir, 'pebble');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'IDEA.md'), newIdeaMd('Pebble', 'A pocket journal.'));
    ideasHome.configure({ dir: () => dir, home: t.home, agentPanes: () => new Map() });
    herdr.workspaces.push({ workspace_id: 'wI', label: 'Ideas' });
  });

  it('trusts the idea folder, then continues without trusting hooks', async () => {
    const p = herdr.addTab('wI', root, 'Pebble · brand', { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_JOB_TOKEN]: 'pebble' }, 'codex');
    p.screen = CODEX_TRUST;
    acceptIdeaFolderTrust(p.pane_id, root, dir);
    await until('the trust answer', () => herdr.keysTo(p.pane_id).length === 1);
    assert.deepEqual(herdr.keysTo(p.pane_id), [['enter']]);
    p.screen = CODEX_HOOKS;
    await until('the hooks answer', () => herdr.keysTo(p.pane_id).length === 2);
    assert.deepEqual(herdr.keysTo(p.pane_id)[1], ['down', 'down', 'enter'], 'option 3: never "Trust all"');
  });

  it('answers nothing on a pane that is not the idea\'s own: unstamped, another idea, or outside its folder', async () => {
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'IDEA.md'), newIdeaMd('Other', 'x'));
    const unstamped = herdr.addTab('wI', root, 'x', {}, 'codex');
    const wrongIdea = herdr.addTab('wI', root, 'x', { [IDEA_JOB_TOKEN]: 'other' }, 'codex');
    const elsewhere = herdr.addTab('wI', os.tmpdir(), 'x', { [IDEA_JOB_TOKEN]: 'pebble' }, 'codex');
    for (const p of [unstamped, wrongIdea, elsewhere]) {
      p.screen = CODEX_TRUST;
      acceptIdeaFolderTrust(p.pane_id, root, dir);
    }
    // A folder that isn't a direct child of the ideas folder is never watched at all.
    const outside = herdr.addTab('wI', os.tmpdir(), 'x', { [IDEA_JOB_TOKEN]: 'pebble' }, 'codex');
    outside.screen = CODEX_TRUST;
    acceptIdeaFolderTrust(outside.pane_id, fs.realpathSync(os.tmpdir()), dir);
    await new Promise((r) => setTimeout(r, 2500));
    for (const p of [unstamped, wrongIdea, elsewhere, outside]) assert.deepEqual(herdr.keysTo(p.pane_id), [], p.pane_id);
    assert.equal(isIdeaPane(herdr.snapshot() as never, wrongIdea.pane_id, root), false);
  });
});

describe('#96 guard: the hidden Ideas herdr workspace is never a Workspace', () => {
  it('is not in FleetState.workspaces, nor a primary/unattributed Workspace in the audit', async () => {
    herdr.workspaces = [
      { workspace_id: 'w1', label: 'shephrd' },
      { workspace_id: 'wI', label: 'Ideas' },
    ];
    herdr.tabs = [];
    herdr.panes = [];
    herdr.addTab('w1', '/tmp/shephrd-repo', 'main', {}, 'claude');
    // The Ideas workspace: its stamped first pane, an idea's planning agent, a Codex job (brand/mockups).
    herdr.addTab('wI', '/tmp/ideas', 'Ideas', { [ROLE_TOKEN]: IDEAS_ROLE });
    herdr.addTab('wI', '/tmp/ideas/pebble', 'Pebble', { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_TOKEN]: 'pebble' }, 'claude');
    herdr.addTab('wI', '/tmp/ideas/pebble', 'Pebble · mockups', { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_JOB_TOKEN]: 'pebble' }, 'codex');
    const fleet = new Fleet();
    // No repo profiling or logo runs from a test.
    Object.assign(fleet as object, { profiler: { observe() {}, refreshAll() {}, profile: () => null }, logos: { observe() {}, logo: () => null } });
    await fleet.sync();
    assert.deepEqual(
      fleet.state.workspaces.map((w) => w.id),
      ['w1'],
    );
    assert.deepEqual([...fleet.ideasWorkspaceIds], ['wI']);
    assert.deepEqual(fleet.ideaAgents.map((a) => a.paneId).sort(), herdr.panes.filter((p) => p.workspace_id === 'wI' && p.agent).map((p) => p.pane_id).sort());
    const a = audit(fleet.snapshot, fleet.state, () => 'ok');
    assert.equal(a.notes.filter((n) => /wI|Ideas/.test(n)).length, 0, a.notes.join('; '));
    assert.deepEqual(a.missing.filter((m) => m.workspaceId === 'wI'), []);
    assert.deepEqual(a.ideas, { workspaces: 1, agents: 2 });
  });
});

describe('#96 note ideas', () => {
  let base = '';
  let dir = '';
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  before(async () => {
    const t = tempHome();
    dir = t.dir;
    fs.mkdirSync(path.join(dir, 'old-idea'));
    fs.writeFileSync(path.join(dir, 'old-idea', 'IDEA.md'), newIdeaMd('Old idea', 'From before.'));
    fs.utimesSync(path.join(dir, 'old-idea'), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
    ideasHome.configure({ dir: () => dir, home: t.home, agentPanes: () => ideaAgentPanes(herdr.snapshot() as never) });
    const app = express();
    app.use(express.json());
    app.use('/api', ideasRouter({ sync: async () => {}, content: async () => null, snapshot: null, emit: () => true } as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  });
  after(() => server.close());

  it('jot, list (merged, newest first), edit, and refuse bad notes', async () => {
    const before = fs.readdirSync(dir).length;
    const a = await call('POST', '/ideas/notes', { title: 'Plant diary\nwatering reminders for balcony plants' });
    assert.equal(a.status, 200);
    assert.match(String(a.body.id), /^note-[0-9a-f]{8}$/);
    assert.equal(a.body.stage, 'note');
    assert.equal(a.body.root, null);
    assert.equal(a.body.name, 'Plant diary');
    assert.equal(a.body.pitch, 'watering reminders for balcony plants');
    assert.equal(a.body.done, 0);
    assert.equal(fs.readdirSync(dir).length, before, 'no folder for a note');
    assert.equal((await call('POST', '/ideas/notes', { title: '  ' })).status, 400);
    assert.equal((await call('POST', '/ideas/notes', { title: 3 })).status, 400);
    const list = (await (await fetch(`${base}/ideas`)).json()) as { id: string; stage: string }[];
    // (Graduated records of other test files share this data dir: left out.)
    assert.deepEqual(list.filter((i) => i.stage !== 'graduated').map((i) => [i.id, i.stage]), [[a.body.id, 'note'], ['old-idea', 'active']]);
    const e = await call('PATCH', `/ideas/${a.body.id}`, { note: 'and a weekly photo' });
    assert.equal(e.status, 200);
    assert.equal(e.body.name, 'Plant diary');
    assert.equal(e.body.pitch, 'and a weekly photo');
    assert.equal((await call('GET', `/ideas/${a.body.id}`)).body.pitch, 'and a weekly photo');
    // A note has no checklist to start or graduate yet.
    assert.equal((await call('POST', `/ideas/${a.body.id}/pipeline`)).status, 409);
    assert.equal((await call('GET', `/ideas/${a.body.id}/graduate`)).body.ready, false);
  });

  it('delete removes a note and refuses an idea with a folder', async () => {
    const a = await call('POST', '/ideas/notes', { title: 'Throwaway' });
    assert.equal((await call('DELETE', `/ideas/${a.body.id}`)).status, 200);
    assert.equal((await call('GET', `/ideas/${a.body.id}`)).status, 404);
    assert.equal((await call('DELETE', `/ideas/${a.body.id}`)).status, 404);
    assert.equal((await call('DELETE', '/ideas/old-idea')).status, 409);
    assert.equal((await call('PATCH', '/ideas/old-idea', { title: 'x' })).status, 409);
    assert.ok(fs.existsSync(path.join(dir, 'old-idea', 'IDEA.md')), 'the folder is untouched');
  });

  it('start makes the note a real idea and starts its checklist like a new one', async () => {
    const a = await call('POST', '/ideas/notes', { title: 'Tide clock', note: 'A widget that shows the next high tide.' });
    const s = await call('POST', `/ideas/${a.body.id}/start`);
    assert.equal(s.status, 200, JSON.stringify(s.body));
    const idea = s.body.idea as { id: string; root: string; stage: string; name: string; pitch: string };
    assert.equal(idea.id, 'tide-clock');
    assert.equal(idea.stage, 'active');
    assert.equal(idea.root, path.join(dir, 'tide-clock'));
    assert.equal(idea.pitch, 'A widget that shows the next high tide.');
    assert.ok(fs.existsSync(path.join(idea.root, '.git')));
    assert.match(fs.readFileSync(path.join(idea.root, 'docs', 'brief', 'DESCRIPTION.md'), 'utf8'), /next high tide/);
    assert.equal((await call('GET', `/ideas/${a.body.id}`)).status, 404, 'the note is gone');
    assert.equal(getStoredIdea('tide-clock')?.items?.research?.status, 'working');
    const pane = herdr.panes.find((p) => p.tokens[IDEA_TOKEN] === 'tide-clock')!;
    await until('the first message', () => herdr.calls.some((c) => c.method === 'agent.prompt' && c.params.target === pane.pane_id));
    const text = String(herdr.calls.find((c) => c.method === 'agent.prompt' && c.params.target === pane.pane_id)!.params.text);
    assert.match(text, /Tide clock · Research\]/);
    assert.equal((await call('POST', `/ideas/${a.body.id}/start`)).status, 404);
  });
});

describe('#96 prompts', async () => {
  const { brandPrompt, mockupFormat, mockupsPrompt, parseScreens } = await import('./prompts.ts');
  const { galleryHtml } = await import('./pipeline.ts');
  const idea = { id: 'toy', name: 'Toy Pebble Journal', pitch: 'A pocket journal.' };
  const screens = parseScreens('## S01 — Home\n\n## S02 — Entry\n');

  it('the brand prompt asks for 3 new product names, never the working title', () => {
    const b = brandPrompt(idea, { prd: 'docs/PRD.md' });
    assert.match(b, /"Toy Pebble Journal" is only a working title/);
    assert.match(b, /3 distinct, short, ownable names/);
    assert.match(b, /none of them "Toy Pebble Journal" or a variant of it/);
    assert.match(b, /`name` is the proposed product name alone/);
  });

  it('mockups are phone-portrait by default and landscape for desktop/web screens', () => {
    assert.equal(mockupFormat(null, null), 'portrait');
    assert.equal(mockupFormat('## S01 — Home\nThe iPhone home screen.', 'An iOS app.'), 'portrait');
    assert.equal(mockupFormat('## S01 — Dashboard\nThe web app dashboard in the browser.', 'A SaaS for teams.'), 'landscape');
    assert.equal(mockupFormat('## S01 — Home\nMobile home.', 'Also has a desktop version.'), 'portrait', 'SCREENS.md counts double');
    const p = mockupsPrompt(idea, 'docs/SCREENS.md', screens, null);
    assert.match(p, /portrait 1024x1536/);
    assert.doesNotMatch(p, /1024x1024/);
    assert.match(mockupsPrompt(idea, 'docs/SCREENS.md', screens, null, 'landscape'), /landscape 1536x1024/);
    assert.match(galleryHtml('Toy', screens), /aspect-ratio:auto 1024\/1536/);
    assert.match(galleryHtml('Toy', screens, 'landscape'), /aspect-ratio:auto 1536\/1024/);
  });
});
