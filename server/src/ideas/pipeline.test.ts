import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import type { AgentStatus, AttentionItem, PublishArtifactRequest, ServerEvent } from '@shephrd/shared';
import { ideaCards } from '../workspace-agent/attention.ts';
import { codexBilling, duration, estimate, estimateLine } from './estimate.ts';
import { IdeasHome, ideasHome } from './home.ts';
import { ideasRouter } from './routes.ts';
import { newIdeaMd } from './idea-md.ts';
import { IDEAS_ATTENTION_SCOPE, IdeaPipeline, commitIdeaFiles, galleryHtml, isPng, type PipelineDeps } from './pipeline.ts';
import { brandPrompt, mockupsPrompt, parseScreens } from './prompts.ts';
import { getStoredIdea, updateStoredIdea } from './store.ts';
import { StuckPrompts } from '../prompts/stuck.ts';

// ---- A fake world: temp ideas folder, fake agents, no herdr, no Codex, no real images ----------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const LONG = (title: string, extra = '') => `# ${title}\n\n${'A concrete paragraph about this idea and what v1 must do. '.repeat(8)}\n${extra}`;
const SCREENS = LONG('Screens', '\n## S01 — Home\n\nPurpose: the feed.\n\n## S02 – Settings & Account\n\nPurpose: settings.\n');
const PAST = new Date(Date.now() - 60 * 60_000);

function tempHome() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-pipeline-')));
  const dir = path.join(home, 'Documents', 'code', 'expeiremnts');
  fs.mkdirSync(dir, { recursive: true });
  return { home, dir };
}

class World {
  id: string;
  root: string;
  dir: string;
  homeDir: string;
  home: IdeasHome;
  status = new Map<string, AgentStatus | 'gone'>();
  prompts: { pane: string; text: string }[] = [];
  codexJobs: { pane: string; label: string; prompt: string }[] = [];
  published: PublishArtifactRequest[] = [];
  commits: { files: string[]; message: string }[] = [];
  closed: string[] = [];
  events: ServerEvent[] = [];
  planner = 'pl-1';
  pipeline: IdeaPipeline;

  constructor(md?: string) {
    const t = tempHome();
    this.id = `idea-${randomBytes(4).toString('hex')}`;
    this.root = path.join(t.dir, this.id);
    this.dir = t.dir;
    this.homeDir = t.home;
    fs.mkdirSync(this.root);
    fs.writeFileSync(path.join(this.root, 'IDEA.md'), md ?? newIdeaMd('Pocket Coach', 'A tiny coach in your pocket.'));
    this.home = new IdeasHome({ dir: () => t.dir, home: t.home, agentPanes: () => new Map([[this.id, this.planner]]) });
    this.status.set(this.planner, 'idle');
    this.pipeline = new IdeaPipeline(this.deps());
  }

  deps(): PipelineDeps {
    return {
      home: this.home,
      planner: async () => this.planner,
      codex: async (_id, _root, label, prompt) => {
        const pane = `cx-${this.codexJobs.length + 1}`;
        this.codexJobs.push({ pane, label, prompt });
        this.status.set(pane, 'working');
        return pane;
      },
      prompt: async (pane, text) => {
        this.prompts.push({ pane, text });
      },
      status: (pane) => this.status.get(pane) ?? 'gone',
      close: async (pane) => {
        this.closed.push(pane);
        this.status.set(pane, 'gone');
      },
      publish: (_root, req) => {
        this.published.push(req);
        return req.id ?? `art-${String(this.published.length).padStart(12, '0')}`;
      },
      commit: async (_root, files, message) => {
        this.commits.push({ files, message });
      },
      billing: () => 'chatgpt-plan',
      emit: (ev) => this.events.push(ev),
      now: Date.now,
    };
  }

  write(rel: string, body: string | Buffer, mtime?: Date) {
    const f = path.join(this.root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    if (mtime) fs.utimesSync(f, mtime, mtime);
  }

  writeBrand(names: string[], mtime?: Date) {
    names.forEach((name, i) => {
      const n = i + 1;
      this.write(`design/brand/option-${n}/brand.json`, JSON.stringify({ name, tagline: `${name} tagline`, palette: [{ name: 'Ink', hex: '#112233' }, { name: 'bad', hex: 'nope' }], typography: { display: 'Inter', body: 'Inter' }, rationale: 'why' }), mtime);
      this.write(`design/brand/option-${n}/brand.md`, `# ${name}\n`, mtime);
      this.write(`design/brand/option-${n}/logo.png`, PNG, mtime);
    });
  }

  idea() {
    return this.home.get(this.id)!;
  }
  item(id: string) {
    return this.idea().items.find((i) => i.id === id)!;
  }
  cards(): AttentionItem[] {
    return this.pipeline.cards().filter((c) => c.ideaId === this.id);
  }
  card(item: string) {
    return this.cards().find((c) => c.id === `idea:${this.id}:${item}`);
  }
  ideaMd() {
    return fs.readFileSync(path.join(this.root, 'IDEA.md'), 'utf8');
  }
  lastPrompt() {
    return this.prompts.at(-1)!;
  }
}

describe('idea pipeline', () => {
  it('walks a fake idea from 0/4 to 4/4 through its cards', async () => {
    const w = new World();
    assert.equal(w.idea().done, 0);

    // PRD: started, written while the agent works, reviewed once it is idle.
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('prd').status, 'working');
    assert.match(w.lastPrompt().text, /docs\/PRD\.md/);
    assert.match(w.lastPrompt().text, /Problem, Users, Goals, v1 scope, Non-goals, Success metrics, Risks/);
    w.status.set(w.planner, 'working');
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'not while the agent is still working');
    w.status.set(w.planner, 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'review');
    assert.equal(w.published.at(-1)?.path, 'docs/PRD.md');
    const prdCard = w.card('prd')!;
    assert.equal(prdCard.workspaceId, IDEAS_ATTENTION_SCOPE);
    assert.equal(prdCard.kind, 'approval');
    assert.deepEqual(prdCard.options.map((o) => o.key), ['approve', 'redirect']);
    assert.match(prdCard.options[0]!.description ?? '', /^Recommended/);
    assert.deepEqual(prdCard.actions, ['approve', 'request-changes']);
    assert.ok(w.events.some((e) => e.type === 'attention' && e.workspaceId === IDEAS_ATTENTION_SCOPE));

    await w.pipeline.answer(w.id, 'prd', 'approve');
    assert.match(w.ideaMd(), /- \[x\] PRD — docs\/PRD\.md/);
    assert.deepEqual(w.commits.at(-1), { files: ['docs/PRD.md', 'IDEA.md'], message: 'idea: PRD approved' });
    assert.equal(w.idea().done, 1);
    // Flows start right after: the planning agent is asked for them from the approved PRD.
    assert.equal(w.item('flows').status, 'working');
    assert.match(w.lastPrompt().text, /docs\/FLOWS\.md/);
    assert.match(w.lastPrompt().text, /docs\/PRD\.md/);

    w.write('docs/FLOWS.md', LONG('Flows'));
    await w.pipeline.tick();
    await w.pipeline.answer(w.id, 'flows', 'approve');
    assert.equal(w.item('screens').status, 'working');
    assert.match(w.lastPrompt().text, /## S01 — Name/);

    w.write('docs/SCREENS.md', SCREENS);
    await w.pipeline.tick();
    const screensCard = w.card('screens')!;
    assert.deepEqual(screensCard.options.map((o) => o.key), ['approve', 'approve-mockups', 'redirect']);
    assert.equal(screensCard.options[1]!.label, 'Approve + generate mockups');
    assert.match(screensCard.options[1]!.description ?? '', /2 images · ~2 min · ChatGPT plan quota/);

    // Approve + mockups: the item is done at once; mockups run on Codex and never block it.
    await w.pipeline.answer(w.id, 'screens', 'approve-mockups');
    assert.equal(w.item('screens').status, 'done');
    assert.equal(w.codexJobs.length, 1);
    assert.match(w.codexJobs[0]!.prompt, /design\/screens\/S01-home\.png/);
    assert.match(w.codexJobs[0]!.prompt, /design\/screens\/S02-settings-account\.png/);
    assert.match(w.codexJobs[0]!.prompt, /generated_images/);
    assert.deepEqual(w.item('screens').progress, { done: 0, total: 2, current: 'S01 — Home' });

    // The brand item waits on its go-ahead, which shows the estimate before any image work.
    const gate = w.card('brand')!;
    assert.match(gate.summary, /3 images · ~3 min · ChatGPT plan quota/);
    assert.deepEqual(gate.options.map((o) => o.key), ['start', 'skip']);
    assert.equal(w.codexJobs.length, 1, 'no logo work before the go-ahead');

    w.write('design/screens/S01-home.png', PNG);
    await w.pipeline.tick();
    assert.equal(w.item('screens').progress?.done, 1);
    w.write('design/screens/S02-settings-account.png', PNG);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('screens').progress?.done, 2);
    assert.ok(fs.existsSync(path.join(w.root, 'design/screens/index.html')));
    assert.equal(w.published.at(-1)?.path, 'design/screens');
    assert.equal(w.published.at(-1)?.kind, 'mockup');
    assert.deepEqual(w.closed, ['cx-1']);
    assert.equal(w.commits.at(-1)?.message, 'idea: Screens mockups');

    await w.pipeline.answer(w.id, 'brand', 'start');
    assert.equal(w.codexJobs.length, 2);
    assert.match(w.codexJobs[1]!.prompt, /design\/brand\/option-N\//);
    assert.match(w.codexJobs[1]!.prompt, /copy the final PNG to exactly `design\/brand\/option-N\/logo\.png`/);
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.card('brand'), undefined);

    w.writeBrand(['Lumen', 'Kite', 'Orbit']);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'working', 'Codex is still working');
    assert.equal(w.item('brand').progress?.done, 3);
    w.status.set('cx-2', 'idle');
    await w.pipeline.tick();
    const brandCard = w.card('brand')!;
    assert.equal(brandCard.media?.length, 3);
    assert.deepEqual(brandCard.options.map((o) => o.label), ['1: Lumen', '2: Kite', '3: Orbit', 'Re-roll']);
    assert.deepEqual(brandCard.actions, ['request-changes']);
    assert.deepEqual(w.idea().brandOptions?.[0]?.palette, [{ name: 'Ink', hex: '#112233' }]);

    await w.pipeline.answer(w.id, 'brand', '2');
    const idea = w.idea();
    assert.equal(idea.done, 4);
    assert.equal(idea.brandChoice, 2);
    assert.match(fs.readFileSync(path.join(w.root, 'design/brand/CHOSEN.md'), 'utf8'), /# Chosen brand: Kite/);
    assert.match(w.ideaMd(), /- \[x\] Logo & branding — design\/brand\//);
    assert.ok(w.commits.at(-1)!.files.includes('design/brand/CHOSEN.md'));
    assert.ok(w.closed.includes('cx-2'));
    assert.deepEqual(w.cards(), []);
  });

  it('redirect sends the note to the agent and reruns the item; the old file does not count', async () => {
    const w = new World();
    await w.pipeline.startNext(w.id);
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'review');
    fs.utimesSync(path.join(w.root, 'docs/PRD.md'), PAST, PAST);

    await w.pipeline.answer(w.id, 'prd', 'redirect', 'Cut the scope to one platform.');
    assert.equal(w.item('prd').status, 'working');
    assert.match(w.lastPrompt().text, /Cut the scope to one platform\./);
    assert.equal(w.lastPrompt().pane, w.planner);
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'the unchanged file is not a new version');
    w.write('docs/PRD.md', LONG('PRD v2'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'review');
    assert.match(w.ideaMd(), /- \[ \] PRD/, 'never checked without approval');
  });

  it('brand re-roll and redirect redraw the options; old logos do not count', async () => {
    const w = new World(newIdeaMd('Kit', 'A kit.').replace(/- \[ \] (PRD|User flows|Screens)/g, '- [x] $1'));
    await w.pipeline.startNext(w.id);
    assert.ok(w.card('brand'), 'the go-ahead card first');
    await w.pipeline.answer(w.id, 'brand', 'start');
    w.writeBrand(['A', 'B', 'C']);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'review');
    for (const n of [1, 2, 3]) for (const f of ['brand.json', 'logo.png']) fs.utimesSync(path.join(w.root, `design/brand/option-${n}/${f}`), PAST, PAST);

    await w.pipeline.answer(w.id, 'brand', 'reroll');
    assert.equal(w.codexJobs.length, 1, 'the same Codex tab is reused');
    assert.equal(w.lastPrompt().pane, 'cx-1');
    assert.match(w.lastPrompt().text, /completely new directions/);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.item('brand').progress?.done, 0);
    assert.equal(w.idea().brandOptions, undefined);

    w.writeBrand(['D', 'E', 'F']);
    await w.pipeline.tick();
    assert.deepEqual(w.card('brand')!.options.map((o) => o.label), ['1: D', '2: E', '3: F', 'Re-roll']);

    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'redirect'), /note is required/);
    for (const n of [1, 2, 3]) for (const f of ['brand.json', 'logo.png']) fs.utimesSync(path.join(w.root, `design/brand/option-${n}/${f}`), PAST, PAST);
    // Request changes on the card = a free-text redirect (the hook is wired when the pipeline starts).
    w.pipeline.start(60_000);
    w.pipeline.stop();
    await ideaCards.decide!(`idea:${w.id}:brand`, 'request-changes', 'Warmer colours');
    assert.match(w.lastPrompt().text, /Warmer colours/);
    assert.equal(w.item('brand').status, 'working');
  });

  it('skips items already checked (an agent-written IDEA.md with its own PRD path)', async () => {
    const md = `# Streamer Reaction — idea\n\n**Pitch:** A facecam that reacts.\n\n## Graduation checklist\n\n- [x] PRD: [docs/PLAN.md](docs/PLAN.md) covers it\n- [ ] User flows (docs/FLOWS.md)\n- [ ] Breakdown of all screens (docs/SCREENS.md)\n- [ ] Logos and branding (design/brand/)\n`;
    const w = new World(md);
    w.write('docs/PLAN.md', LONG('Plan'));
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('prd').status, 'done');
    assert.equal(w.item('flows').status, 'working');
    assert.match(w.lastPrompt().text, /docs\/PLAN\.md/);
    await w.pipeline.tick();
    assert.equal(w.card('prd'), undefined);
  });

  it("picks up the next item's file the planning agent wrote on its own, only once it is idle", async () => {
    const w = new World();
    w.status.set(w.planner, 'working');
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'todo');
    w.status.set(w.planner, 'idle');
    // A later item written first is not reviewed out of order.
    w.write('docs/FLOWS.md', LONG('Flows'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'review');
    assert.equal(w.item('flows').status, 'todo');
    assert.equal(w.prompts.length, 0, 'nothing was sent');
  });

  it('refuses answers out of order or out of state, and bad input', async () => {
    const w = new World();
    await assert.rejects(w.pipeline.answer(w.id, 'flows', 'start'), (e: Error & { status?: number }) => e.status === 409 && /PRD comes first/.test(e.message));
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'approve'), (e: Error & { status?: number }) => e.status === 409);
    await assert.rejects(w.pipeline.answer(w.id, 'nope', 'approve'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'merge'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'start', 5), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer('missing-idea', 'prd', 'start'), (e: Error & { status?: number }) => e.status === 404);
    await w.pipeline.startNext(w.id);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'start'), /already running/);
    w.write('docs/PRD.md', 'too short');
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'a trivial file is not a PRD');
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'approve-mockups'), (e: Error & { status?: number }) => e.status === 409);
  });

  it('a run whose agent went away fails with a Retry card; Retry runs it again', async () => {
    const w = new World();
    await w.pipeline.startNext(w.id);
    w.planner = 'pl-gone';
    w.status.set('pl-1', 'gone');
    w.home = new IdeasHome({ dir: () => w.dir, home: w.homeDir, agentPanes: () => new Map() });
    w.pipeline = new IdeaPipeline(w.deps());
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'failed');
    const card = w.card('prd')!;
    assert.deepEqual(card.actions, ['retry']);
    w.status.set('pl-gone', 'idle');
    await w.pipeline.answer(w.id, 'prd', 'retry');
    assert.equal(w.item('prd').status, 'working');
    assert.equal(w.lastPrompt().pane, 'pl-gone');
  });

  it('resumes after a restart: a live Codex pane is watched again, never started twice', async () => {
    const w = new World(newIdeaMd('Kit', 'A kit.').replace(/- \[ \] (PRD|User flows|Screens)/g, '- [x] $1'));
    await w.pipeline.answer(w.id, 'brand', 'start');
    await w.pipeline.answer(w.id, 'brand', 'start');
    assert.equal(w.codexJobs.length, 1);
    const restarted = new IdeaPipeline(w.deps());
    w.writeBrand(['A', 'B', 'C']);
    w.status.set('cx-1', 'idle');
    await restarted.tick();
    assert.equal(w.codexJobs.length, 1);
    assert.equal(w.item('brand').status, 'review');
    assert.equal(getStoredIdea(w.id)?.items?.brand?.paneId, 'cx-1');
  });

  it('answers through /attention/outcome and a quick reply in the idea chat', async () => {
    const w = new World();
    w.pipeline.start(60_000);
    w.pipeline.stop();
    await w.pipeline.startNext(w.id);
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    const card = w.pipeline.list().find((c) => c.id === `idea:${w.id}:prd`)!;
    assert.ok(card);
    assert.equal(await w.pipeline.replyToCard(w.id, 'just chatting'), null);
    assert.equal(await w.pipeline.replyToCard('other-idea', `Re: ${card.title} (approval ${card.id}) — Approve`), null);
    const out = await w.pipeline.replyToCard(w.id, `Re: ${card.title} (approval ${card.id}) — Approve`);
    assert.equal(out?.item, 'prd');
    assert.equal(w.item('prd').status, 'done');

    w.write('docs/FLOWS.md', LONG('Flows'));
    await w.pipeline.tick();
    await ideaCards.decide!(`idea:${w.id}:flows`, 'approve', null);
    assert.equal(w.item('flows').status, 'done');
    await assert.rejects(ideaCards.decide!(`idea:${w.id}:screens`, 'acknowledge', null), (e: Error & { status?: number }) => e.status === 400);
  });
});

describe('idea pipeline routes', () => {
  it('POST /ideas/:id/pipeline, /ideas/:id/answer and GET /attention/ideas', async () => {
    const w = new World();
    ideasHome.configure({ dir: () => w.dir, home: w.homeDir, agentPanes: () => new Map([[w.id, w.planner]]) });
    const app = express();
    app.use(express.json());
    app.use('/api', ideasRouter({ content: async () => null, sync: async () => {} } as never, { pipeline: w.pipeline }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      assert.equal((await post('/ideas/nope/pipeline', {})).status, 404);
      assert.equal((await post(`/ideas/${w.id}/answer`, { item: 'prd', choice: 'approve' })).status, 409);
      assert.equal((await post(`/ideas/${w.id}/answer`, { item: 'prd', choice: 'rm -rf' })).status, 400);
      const started = await post(`/ideas/${w.id}/pipeline`, {});
      assert.equal(started.status, 200);
      assert.deepEqual(await started.json(), { ok: true, item: 'prd', status: 'working', sentTo: w.planner });
      w.write('docs/PRD.md', LONG('PRD'));
      await w.pipeline.tick();
      const cards = (await (await fetch(`${base}/attention/ideas`)).json()) as AttentionItem[];
      assert.ok(cards.some((c) => c.id === `idea:${w.id}:prd` && c.ideaId === w.id));
      const ok = await post(`/ideas/${w.id}/answer`, { item: 'prd', choice: 'approve' });
      assert.equal(ok.status, 200);
      assert.equal(w.item('prd').status, 'done');
    } finally {
      server.close();
    }
  });
});

describe('idea pipeline helpers', () => {
  it('parses SCREENS.md headings into codes, names and mockup paths', () => {
    assert.deepEqual(parseScreens(SCREENS), [
      { code: 'S01', name: 'Home', file: 'design/screens/S01-home.png' },
      { code: 'S02', name: 'Settings & Account', file: 'design/screens/S02-settings-account.png' },
    ]);
    assert.deepEqual(
      parseScreens('## S1: Login\n### S2 — not a screen\n## S03 - **Feed** ##\n## S1 — duplicate\n## Overview\n').map((s) => [s.code, s.name]),
      [
        ['S1', 'Login'],
        ['S03', 'Feed'],
      ],
    );
    assert.deepEqual(parseScreens('no screens here'), []);
  });

  it('estimates images, time and billing', () => {
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-codex-'));
    assert.equal(codexBilling(codexHome), 'api-key', 'no auth file');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt' }));
    assert.equal(codexBilling(codexHome), 'chatgpt-plan');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'x' }));
    assert.equal(codexBilling(codexHome), 'api-key');
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{not json');
    assert.equal(codexBilling(codexHome), 'api-key');

    const e = estimate({ logos: 3, screens: 0 }, 'chatgpt-plan');
    assert.deepEqual(e, { logos: 3, screens: 0, images: 3, secondsPerImage: 45, usdPerImageApi: 0.05, billing: 'chatgpt-plan' });
    assert.equal(estimateLine(e), '3 images · ~3 min · ChatGPT plan quota');
    assert.equal(estimateLine(estimate({ logos: 3, screens: 8 }, 'api-key')), '11 images · ~9 min · ≈ $0.55 on your API key');
    assert.equal(estimateLine(estimate({ logos: 0, screens: 1 }, 'chatgpt-plan')), '1 image · ~45 s · ChatGPT plan quota');
    assert.equal(duration(100 * 45), '~1 h 15 min');
  });

  it('checks PNGs by signature and time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-png-'));
    fs.writeFileSync(path.join(dir, 'ok.png'), PNG);
    fs.writeFileSync(path.join(dir, 'fake.png'), 'not a png, just text that claims to be one');
    fs.symlinkSync(path.join(dir, 'ok.png'), path.join(dir, 'link.png'));
    assert.equal(isPng(path.join(dir, 'ok.png')), true);
    assert.equal(isPng(path.join(dir, 'fake.png')), false);
    assert.equal(isPng(path.join(dir, 'link.png')), false, 'never through a symlink');
    assert.equal(isPng(path.join(dir, 'missing.png')), false);
    assert.equal(isPng(path.join(dir, 'ok.png'), Date.now() + 60_000), false, 'older than the run');
  });

  it('image prompts name the exact output paths and the copy out of generated_images', () => {
    const idea = { id: 'x', name: 'X', pitch: 'p' };
    const b = brandPrompt(idea, { prd: 'docs/PRD.md' });
    assert.match(b, /\$imagegen/);
    assert.match(b, /\$CODEX_HOME\/generated_images/);
    assert.match(b, /brand\.json/);
    assert.match(b, /Do not edit IDEA\.md/);
    const m = mockupsPrompt(idea, 'docs/SCREENS.md', parseScreens(SCREENS), 'design/brand/CHOSEN.md');
    assert.match(m, /S01 — Home → `design\/screens\/S01-home\.png`/);
    assert.match(m, /design\/brand\/CHOSEN\.md/);
    assert.match(galleryHtml('<X>', parseScreens(SCREENS)), /&lt;X&gt; — 2 screens[\s\S]*src="S01-home\.png"/);
  });

  it('commits approved files on main only', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-idea-git-'));
    const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
    Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env });
    fs.writeFileSync(path.join(root, 'IDEA.md'), '# X\n');
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'PRD.md'), 'prd');
    fs.writeFileSync(path.join(root, 'scratch.txt'), 'not mine');
    await commitIdeaFiles(root, ['docs/PRD.md', 'IDEA.md', 'docs/missing.md'], 'idea: PRD approved');
    const log = execFileSync('git', ['log', '--format=%s', '--name-only'], { cwd: root, encoding: 'utf8' });
    assert.match(log, /idea: PRD approved/);
    assert.match(log, /docs\/PRD\.md/);
    assert.doesNotMatch(log, /scratch\.txt/);
    // Nothing changed: no empty commit.
    await commitIdeaFiles(root, ['docs/PRD.md'], 'idea: again');
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), '1');
    execFileSync('git', ['checkout', '-q', '-b', 'other'], { cwd: root, env });
    fs.writeFileSync(path.join(root, 'docs', 'PRD.md'), 'prd 2');
    await commitIdeaFiles(root, ['docs/PRD.md'], 'idea: off main');
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), '1');
  });
});

describe('idea pipeline: an agent stuck on a terminal prompt', () => {
  /** A World whose agents can be stuck: `screens` is what each pane shows; `ownStartup` panes answer their own trust. */
  function stuckWorld() {
    const w = new World();
    const screens = new Map<string, string>();
    const ownStartup = new Set<string>();
    const stuck = new StuckPrompts({ read: async (p) => screens.get(p) ?? '', keys: async () => {}, text: async () => {}, now: Date.now, sleep: async () => {} });
    const deps = w.deps();
    deps.stuck = {
      observe: (pane, agent, opts) => stuck.observe(pane, agent, opts),
      forget: (pane) => stuck.forget(pane),
      startup: async (_root, pane) => ownStartup.has(pane),
    };
    w.pipeline = new IdeaPipeline(deps);
    w.home.stuckOf = (id) => w.pipeline.stuckOf(id);
    return { w, screens, ownStartup, stuck };
  }

  it('shows "Needs you" on the idea and its working item, with a card holding the question and options, until it moves on', async () => {
    const { w, screens } = stuckWorld();
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('prd').status, 'working');
    // The planning agent stops on a y/n question.
    w.status.set(w.planner, 'blocked');
    screens.set(w.planner, 'Need to install the following packages:\ncowsay@1.6.0\nOk to proceed? (y)\n');
    await w.pipeline.tick();
    const idea = w.idea();
    assert.equal(idea.needsYou?.question, 'Ok to proceed?');
    assert.equal(idea.needsYou?.paneId, w.planner);
    assert.equal(w.item('prd').needsYou, true, '"Needs you", not "Working"');
    assert.equal(w.item('flows').needsYou, undefined);
    const card = w.cards().find((c) => c.id.startsWith(`stuck:${w.id}:`))!;
    assert.ok(card, 'a stuck card');
    assert.equal(card.kind, 'blocked');
    assert.equal(card.workspaceId, IDEAS_ATTENTION_SCOPE);
    assert.equal(card.paneId, w.planner);
    assert.equal(card.title, 'Ok to proceed? · Pocket Coach');
    assert.deepEqual(card.options.map((o) => o.label), ['Yes', 'No']);
    assert.equal(card.screenPrompt?.agent, 'Planning agent · Pocket Coach');
    assert.equal(card.id, `stuck:${w.id}:${card.screenPrompt!.id}`);
    // Ticking again on the same screen keeps the one card.
    await w.pipeline.tick();
    assert.equal(w.cards().filter((c) => c.id.startsWith('stuck:')).length, 1);
    // Answered: working again. The card and "Needs you" go.
    w.status.set(w.planner, 'working');
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null);
    assert.equal(w.item('prd').needsYou, undefined);
    assert.equal(w.cards().filter((c) => c.id.startsWith('stuck:')).length, 0);
  });

  it("answers the idea's own folder-trust screen instead of carding it", async () => {
    const { w, screens, ownStartup } = stuckWorld();
    w.status.set(w.planner, 'blocked');
    screens.set(w.planner, readFileSync(new URL('../prompts/fixtures/screens/claude-trust.txt', import.meta.url), 'utf8'));
    ownStartup.add(w.planner);
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null);
    assert.equal(w.cards().filter((c) => c.id.startsWith('stuck:')).length, 0);
    // Not its own (no stamp, another folder): the trust screen is the user's call, on a card, with no default.
    ownStartup.clear();
    await w.pipeline.tick();
    const card = w.cards().find((c) => c.id.startsWith('stuck:'))!;
    assert.equal(card.screenPrompt?.question, 'Trust this folder so Claude Code can work in it?');
    assert.equal(card.screenPrompt?.destructive, true);
  });

  const fixture = (name: string) => readFileSync(new URL(`../prompts/fixtures/screens/${name}`, import.meta.url), 'utf8');
  const CODEX_AT_REST = '  >_ OpenAI Codex (v0.160.0)\n     ~/Documents/code/expeiremnts/x\n\n› Ask Codex to do anything\n  ? for shortcuts\n';

  it("regression: a brand Codex job herdr reports `idle` on its hook review is read, answered, or carded as \"Needs you\"", async () => {
    // What left adhd-cooking-assist's "Logo & branding" at "Working": Codex sat on "Hooks need review" and herdr
    // called it idle, so the pipeline (which read only `blocked` panes) never looked at it.
    const { w, screens, ownStartup } = stuckWorld();
    updateStoredIdea(w.id, { items: { brand: { status: 'working', paneId: 'cx-brand', startedAt: Date.now(), gate: null } } });
    w.status.set('cx-brand', 'idle');
    screens.set('cx-brand', fixture('codex-hooks.txt'));
    // Its own pane: the startup answer takes it ("Continue without trusting"), no card.
    ownStartup.add('cx-brand');
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null);
    // Not one it can answer: a card, and the brand item says "Needs you", not "Working".
    ownStartup.clear();
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou?.paneId, 'cx-brand');
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.item('brand').needsYou, true);
    const card = w.cards().find((c) => c.id.startsWith(`stuck:${w.id}:`))!;
    assert.equal(card.screenPrompt?.agent, 'Logo & branding agent · Pocket Coach');
    assert.deepEqual(card.options.map((o) => o.label), ['Review hooks', 'Trust all and continue', "Continue without trusting (hooks won't run)"]);
    // Answered: Codex at rest (or at work) shows no menu, so the card and "Needs you" go, while it stays idle.
    screens.set('cx-brand', CODEX_AT_REST);
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null);
    assert.equal(w.item('brand').needsYou, undefined);
    assert.equal(w.cards().filter((c) => c.id.startsWith('stuck:')).length, 0);
  });

  it('regression: the Screens mockups tab (Screens already approved) is read too: stuck on folder trust, Screens needs you', async () => {
    const { w, screens, ownStartup } = stuckWorld();
    w.write('docs/SCREENS.md', SCREENS);
    fs.writeFileSync(path.join(w.root, 'IDEA.md'), w.ideaMd().replace('- [ ] Screens', '- [x] Screens'));
    updateStoredIdea(w.id, { items: { screens: { status: null, mockups: { paneId: 'cx-mock', startedAt: Date.now(), total: 2, finished: false } } } });
    assert.equal(w.item('screens').status, 'done');
    w.status.set('cx-mock', 'blocked');
    screens.set('cx-mock', fixture('codex-trust.txt'));
    ownStartup.add('cx-mock');
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null, 'its own trust screen is answered, not carded');
    ownStartup.clear();
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou?.paneId, 'cx-mock');
    assert.equal(w.item('screens').needsYou, true);
    assert.equal(w.cards().find((c) => c.id.startsWith('stuck:'))?.screenPrompt?.agent, 'Mockups agent · Pocket Coach');
  });

  it('an idle Codex job at rest is not a prompt: no card', async () => {
    const { w, screens } = stuckWorld();
    updateStoredIdea(w.id, { items: { brand: { status: 'working', paneId: 'cx-brand', startedAt: Date.now(), gate: null } } });
    w.status.set('cx-brand', 'idle');
    screens.set('cx-brand', CODEX_AT_REST);
    await w.pipeline.tick();
    assert.equal(w.idea().needsYou, null);
    assert.equal(w.cards().filter((c) => c.id.startsWith('stuck:')).length, 0);
  });
});
