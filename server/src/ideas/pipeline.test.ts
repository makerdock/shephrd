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
import { LIMITS as ARTIFACT_LIMITS } from '../artifacts/store.ts';
import { DESIGN_SYSTEM_FILES, IDEAS_ATTENTION_SCOPE, ITEM_DEPS, IdeaPipeline, LANDING_GITIGNORE, LANDING_SKILL_ERROR, commitIdeaFiles, depsOf, designSystemDone, galleryHtml, isPng, landingDone, readTokens, type PipelineDeps } from './pipeline.ts';
import { brandPrompt, designSystemPrompt, landingPrompt, mockupsPrompt, parseScreens, prdPrompt, researchPrompt } from './prompts.ts';
import { getStoredIdea, updateStoredIdea } from './store.ts';
import { BRAND_EXPECTED } from './brand-normalize.ts';
import { snapshot, svg, writeCanonical, writeEmberline, writePickleSwap } from './brand-fixtures.ts';
import { StuckPrompts } from '../prompts/stuck.ts';

// ---- A fake world: temp ideas folder, fake agents, no herdr, no Codex, no real images ----------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const LONG = (title: string, extra = '') => `# ${title}\n\n${'A concrete paragraph about this idea and what v1 must do. '.repeat(8)}\n${extra}`;
const SCREENS = LONG('Screens', '\n## S01 — Home\n\nPurpose: the feed.\n\n## S02 – Settings & Account\n\nPurpose: settings.\n');
const PAST = new Date(Date.now() - 60 * 60_000);

/**
 * IDEA.md as Shephrd wrote it before Research and Landing page existed: four items. Most tests below run on it, so
 * they also pin that an older idea keeps its four steps, the logo directions from the PRD, and its 4/4.
 */
const legacyIdeaMd = (name: string, pitch: string) =>
  [`# ${name}`, '', pitch, '', '## Checklist', '- [ ] PRD — docs/PRD.md', '- [ ] User flows — docs/FLOWS.md', '- [ ] Screens — docs/SCREENS.md', '- [ ] Logo & branding — design/brand/', ''].join('\n');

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
    fs.writeFileSync(path.join(this.root, 'IDEA.md'), md ?? legacyIdeaMd('Pocket Coach', 'A tiny coach in your pocket.'));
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

  /** The 3 brand options; `recommended`: the option marked `"recommended": true`, if any. */
  writeBrand(names: string[], mtime?: Date, recommended?: number) {
    names.forEach((name, i) => {
      const n = i + 1;
      this.write(`design/brand/option-${n}/brand.json`, JSON.stringify({ name, tagline: `${name} tagline`, palette: [{ name: 'Ink', hex: '#112233' }, { name: 'bad', hex: 'nope' }], typography: { display: 'Inter', body: 'Inter' }, rationale: 'why', recommended: n === recommended }), mtime);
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

/**
 * Stub agents for `World`: the planning agent writes the file each prompt names (PRD, flows, screens) and goes idle;
 * a Codex brand job writes 3 options (option 2 recommended) and goes idle. Nobody answers anything.
 */
function autoAgents(w: World) {
  const deps = w.deps();
  const write = (text: string) => {
    if (/Make 3 distinct logo/.test(text)) return w.writeBrand(['Lumen', 'Kite', 'Orbit'], undefined, 2);
    const file = /into `([^`]+\.md)`|in `([^`]+\.md)`/.exec(text);
    const rel = file?.[1] ?? file?.[2];
    if (rel) w.write(rel, rel.endsWith('SCREENS.md') ? SCREENS : LONG(rel));
  };
  deps.prompt = async (pane, text) => {
    w.prompts.push({ pane, text });
    write(text);
  };
  deps.codex = async (_id, _root, label, prompt) => {
    const pane = `cx-${w.codexJobs.length + 1}`;
    w.codexJobs.push({ pane, label, prompt });
    w.status.set(pane, 'idle');
    write(prompt);
    return pane;
  };
  w.pipeline = new IdeaPipeline(deps);
  return w;
}

describe('idea pipeline', () => {
  it('an older idea (four items in its IDEA.md) runs its 4 steps back to back with no input from you, and no card ever asks', async () => {
    const w = autoAgents(new World());
    w.pipeline.start(60_000);
    w.pipeline.stop();
    // Creating an idea: the PRD's prompt goes in the planning agent's first message (agent.ts `startIdeaChecklist`).
    const kick = w.pipeline.kickoff(w.id)!;
    assert.match(kick.prompt, /docs\/PRD\.md/);
    assert.match(kick.prompt, /Do not ask the user anything/);
    await kick.started(w.planner);
    w.write('docs/PRD.md', LONG('PRD'));
    const cardsSeen: string[] = [];
    for (let i = 0; i < 6 && w.idea().done < 4; i++) {
      await w.pipeline.tick();
      cardsSeen.push(...w.cards().map((c) => c.id));
    }
    const idea = w.idea();
    assert.equal(idea.done, 4, idea.items.map((i) => `${i.id}:${i.status}`).join(' '));
    assert.deepEqual(cardsSeen, [], 'no approval cards, no go-ahead, no pick');
    // Each step was published, checked and committed on its own.
    assert.match(w.ideaMd(), /- \[x\] PRD — docs\/PRD\.md/);
    assert.match(w.ideaMd(), /- \[x\] Logo & branding — design\/brand\//);
    assert.deepEqual(
      w.commits.map((c) => c.message),
      ['idea: PRD done', 'idea: User flows done', 'idea: Logo & branding done', 'idea: Screens done'],
    );
    assert.deepEqual(w.commits[0]!.files, ['docs/PRD.md', 'IDEA.md']);
    assert.deepEqual(w.published.map((p) => p.path), ['docs/PRD.md', 'docs/FLOWS.md', 'docs/SCREENS.md']);
    // Flows came from the PRD, screens from the flows; the logo ran beside them on Codex, right after the PRD.
    const flows = w.prompts.find((p) => /docs\/FLOWS\.md/.test(p.text))!.text;
    assert.match(flows, /docs\/PRD\.md/);
    assert.match(w.prompts.find((p) => /docs\/SCREENS\.md/.test(p.text))!.text, /## S01 — Name/);
    assert.equal(w.codexJobs.length, 1);
    assert.match(w.codexJobs[0]!.prompt, /"recommended": true/);
    // The recommended brand was applied, the others kept and named so you can switch.
    assert.equal(idea.brandChoice, 2);
    assert.equal(idea.brandOptions?.length, 3);
    const chosen = fs.readFileSync(path.join(w.root, 'design/brand/CHOSEN.md'), 'utf8');
    assert.match(chosen, /# Chosen brand: Kite/);
    assert.match(chosen, /recommended direction, applied automatically/);
    assert.match(chosen, /Option 1: Lumen/);
    assert.match(chosen, /Option 3: Orbit/);
    assert.ok(w.closed.includes('cx-1'));
    // No mockups unless you ask for them.
    assert.equal(w.item('screens').progress ?? null, null);
  });

  it('every doc step ends with a preview image: the agent\'s own when it drew one, else a rendered card (visual proof)', async () => {
    const w = new World();
    const rendered: string[] = [];
    // A fake renderer (no Quick Look in tests): writes a PNG where the card goes.
    w.pipeline = new IdeaPipeline({
      ...w.deps(),
      preview: async (root, doc, opts) => {
        const { ensurePreview } = await import('./preview.ts');
        return ensurePreview(root, doc, opts, async (html, out) => {
          rendered.push(doc);
          assert.match(html, new RegExp(opts.label));
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, PNG);
          return true;
        });
      },
    });
    await w.pipeline.startNext(w.id);
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'done');
    // No preview from the agent: Shephrd rendered the PRD's card, committed it, and the item carries its URL.
    assert.deepEqual(rendered, ['docs/PRD.md']);
    assert.deepEqual(w.commits[0]!.files, ['docs/PRD.md', 'docs/previews/PRD.png', 'IDEA.md']);
    assert.match(w.item('prd').preview ?? '', /\/files\/docs\/previews\/PRD\.png$/);
    // The flows agent was asked to draw its own diagram, and did: that one is kept, nothing is rendered.
    assert.match(w.lastPrompt().text, /flow diagram[\s\S]*docs\/previews\/FLOWS\.png/);
    w.write('docs/FLOWS.md', LONG('Flows'));
    w.write('docs/previews/FLOWS.png', PNG);
    await w.pipeline.tick();
    assert.equal(w.item('flows').status, 'done');
    assert.deepEqual(rendered, ['docs/PRD.md']);
    assert.match(w.item('flows').preview ?? '', /docs\/previews\/FLOWS\.png$/);
    // A step with no preview yet has none (and a renderer that fails never holds a step up).
    assert.equal(w.item('screens').preview ?? null, null);
  });

  it('starts the next steps the moment the PRD is done: flows on the planning agent and the logo on Codex together', async () => {
    const w = new World();
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('prd').status, 'working');
    w.status.set(w.planner, 'working');
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'not while the agent is still working');
    w.status.set(w.planner, 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'done');
    assert.equal(w.item('flows').status, 'working');
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.item('screens').status, 'todo', 'screens waits on flows');
    assert.equal(w.codexJobs.length, 1);
    assert.deepEqual(w.cards(), []);
  });

  it('continues ideas an earlier version left at a gate: in review, behind the logo go-ahead, or between steps', async () => {
    const checked = (...items: string[]) => {
      let md = legacyIdeaMd('Kit', 'A kit.');
      for (const i of items) md = md.replace(`- [ ] ${i}`, `- [x] ${i}`);
      return md;
    };
    // adhd-cooking-assist's shape: flows waiting on approval, the logo behind its go-ahead card.
    const a = new World(checked('PRD'));
    a.write('docs/PRD.md', LONG('PRD'));
    a.write('docs/FLOWS.md', LONG('Flows'));
    updateStoredIdea(a.id, { items: { flows: { status: 'review', paneId: a.planner, reviewAt: Date.now() }, brand: { gate: true, status: null } } });
    await a.pipeline.tick();
    assert.equal(a.item('flows').status, 'done');
    assert.equal(a.item('screens').status, 'working');
    assert.equal(a.item('brand').status, 'working');
    assert.equal(getStoredIdea(a.id)?.items?.brand?.gate, null);
    assert.deepEqual(a.cards(), []);

    // The iPhone accelerometer game's shape: 3/4, the logo never started.
    const b = new World(checked('PRD', 'User flows', 'Screens'));
    updateStoredIdea(b.id, { items: { screens: { status: null, reviewAt: Date.now() } } });
    await b.pipeline.tick();
    assert.equal(b.item('brand').status, 'working');
    assert.equal(b.codexJobs.length, 1);

    // streamer-reaction-extension's shape: its own PRD path checked by hand, nothing else ever run.
    const c = new World(`# Streamer Reaction — idea\n\n**Pitch:** A facecam that reacts.\n\n## Graduation checklist\n\n- [x] PRD: [docs/PLAN.md](docs/PLAN.md) covers it\n- [ ] User flows (docs/FLOWS.md)\n- [ ] Breakdown of all screens (docs/SCREENS.md)\n- [ ] Logos and branding (design/brand/)\n`);
    c.write('docs/PLAN.md', LONG('Plan'));
    await c.pipeline.tick();
    assert.equal(c.item('flows').status, 'working');
    assert.match(c.lastPrompt().text, /docs\/PLAN\.md/);
    assert.equal(c.item('brand').status, 'working');

    // An idea nobody started, or one that is archived, is left alone.
    const d = new World();
    await d.pipeline.tick();
    assert.equal(d.prompts.length, 0);
    assert.equal(d.item('prd').status, 'todo');
  });

  it('an agent that stops to ask is nudged once to decide for itself; nothing reaches you', async () => {
    let now = Date.now();
    const w = new World();
    const deps = w.deps();
    deps.now = () => now;
    w.pipeline = new IdeaPipeline(deps);
    await w.pipeline.startNext(w.id);
    await w.pipeline.tick();
    assert.equal(w.prompts.length, 1, 'not straight away');
    now += 2 * 60_000;
    await w.pipeline.tick();
    assert.equal(w.prompts.length, 2);
    assert.match(w.lastPrompt().text, /Nobody will answer questions here/);
    assert.match(w.lastPrompt().text, /docs\/PRD\.md/);
    now += 10 * 60_000;
    await w.pipeline.tick();
    assert.equal(w.prompts.length, 2, 'only once');
    assert.deepEqual(w.cards(), []);
  });

  it('review stays optional: re-run or redirect a done step, switch the brand, draw mockups', async () => {
    const w = autoAgents(new World());
    await w.pipeline.startNext(w.id);
    for (let i = 0; i < 6 && w.idea().done < 4; i++) await w.pipeline.tick();
    assert.equal(w.idea().done, 4);
    fs.utimesSync(path.join(w.root, 'docs/PRD.md'), PAST, PAST);

    // Redirect a done PRD: unchecked, the note goes to the agent, the old file does not count.
    const deps = w.deps();
    w.pipeline = new IdeaPipeline(deps);
    await w.pipeline.answer(w.id, 'prd', 'redirect', 'Cut the scope to one platform.');
    assert.equal(w.item('prd').status, 'working');
    assert.match(w.ideaMd(), /- \[ \] PRD/);
    assert.match(w.lastPrompt().text, /Cut the scope to one platform\./);
    assert.equal(w.lastPrompt().pane, w.planner);
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'the unchanged file is not a new version');
    w.write('docs/PRD.md', LONG('PRD v2'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'done');
    assert.equal(w.item('flows').status, 'done', 'later steps stay done');

    // Re-run with no note: the item's own prompt again.
    fs.utimesSync(path.join(w.root, 'docs/FLOWS.md'), PAST, PAST);
    await w.pipeline.answer(w.id, 'flows', 'rerun');
    assert.equal(w.item('flows').status, 'working');
    assert.match(w.lastPrompt().text, /Write every user flow/);
    await assert.rejects(w.pipeline.answer(w.id, 'flows', 'rerun'), /already running/);

    // Switch the brand to another option.
    const logosPane = w.item('brand').paneId;
    await w.pipeline.answer(w.id, 'brand', '3');
    assert.equal(w.item('brand').paneId, logosPane, 'a finished brand keeps its pane, so its row can still open the transcript');
    assert.equal(w.idea().brandChoice, 3);
    assert.match(fs.readFileSync(path.join(w.root, 'design/brand/CHOSEN.md'), 'utf8'), /# Chosen brand: Orbit[\s\S]*picked in Shephrd[\s\S]*Option 2: Kite/);
    assert.equal(w.commits.at(-1)?.message, 'idea: Logo & branding switched to option 3');
    assert.equal(w.item('brand').status, 'done');

    // Mockups only when asked, once Screens is done.
    await w.pipeline.answer(w.id, 'screens', 'mockups');
    assert.equal(w.codexJobs.length, 2, 'the logo job, then the mockups');
    const mock = w.codexJobs[1]!;
    assert.equal(mock.pane, 'cx-2');
    assert.match(mock.prompt, /design\/screens\/S01-home\.png/);
    assert.match(mock.prompt, /design\/screens\/S02-settings-account\.png/);
    assert.match(mock.prompt, /generated_images/);
    assert.match(mock.prompt, /design\/brand\/CHOSEN\.md/);
    assert.deepEqual(w.item('screens').progress, { done: 0, total: 2, current: 'S01 — Home' });
    await assert.rejects(w.pipeline.answer(w.id, 'screens', 'mockups'), /already being drawn/);
    w.write('design/screens/S01-home.png', PNG);
    w.write('design/screens/S02-settings-account.png', PNG);
    w.status.set('cx-2', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('screens').progress?.done, 2);
    assert.ok(fs.existsSync(path.join(w.root, 'design/screens/index.html')));
    assert.equal(w.published.at(-1)?.kind, 'mockup');
    assert.deepEqual(w.closed, ['cx-1', 'cx-2']);
    assert.equal(w.commits.at(-1)?.message, 'idea: Screens mockups');
  });

  it('brand re-roll and redirect redraw the options; old logos do not count; the new recommendation is applied', async () => {
    const w = new World(legacyIdeaMd('Kit', 'A kit.').replace(/- \[ \] (PRD|User flows|Screens)/g, '- [x] $1'));
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('brand').status, 'working', 'no go-ahead card first');
    w.writeBrand(['A', 'B', 'C']);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    assert.equal(w.idea().brandChoice, 1, 'no recommendation marked: option 1');
    for (const n of [1, 2, 3]) for (const f of ['brand.json', 'logo.png']) fs.utimesSync(path.join(w.root, `design/brand/option-${n}/${f}`), PAST, PAST);

    await w.pipeline.answer(w.id, 'brand', 'reroll');
    assert.equal(w.codexJobs.length, 2, 'its tab was closed when the first set was applied: a new one');
    assert.match(w.codexJobs[1]!.prompt, /completely new directions/);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.item('brand').progress?.done, 0);
    assert.equal(w.idea().brandOptions, undefined);

    w.writeBrand(['D', 'E', 'F'], undefined, 3);
    w.status.set('cx-2', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    assert.equal(w.idea().brandChoice, 3);
    assert.deepEqual(w.idea().brandOptions?.map((o) => o.name), ['D', 'E', 'F']);

    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'redirect'), /note is required/);
    for (const n of [1, 2, 3]) for (const f of ['brand.json', 'logo.png']) fs.utimesSync(path.join(w.root, `design/brand/option-${n}/${f}`), PAST, PAST);
    await w.pipeline.answer(w.id, 'brand', 'redirect', 'Warmer colours');
    assert.match(w.codexJobs.at(-1)!.prompt, /Warmer colours/);
    assert.equal(w.item('brand').status, 'working');
  });

  it("picks up the next item's file the planning agent wrote on its own, only once it is idle", async () => {
    const w = new World();
    w.status.set(w.planner, 'working');
    w.write('docs/PRD.md', LONG('PRD'));
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'todo');
    w.status.set(w.planner, 'idle');
    // A later item written first is not taken out of order.
    w.write('docs/FLOWS.md', LONG('Flows'), PAST);
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'done');
    assert.equal(w.item('flows').status, 'working', 'asked for, from the PRD');
  });

  it('refuses answers out of order or out of state, and bad input', async () => {
    const w = new World();
    await assert.rejects(w.pipeline.answer(w.id, 'flows', 'start'), (e: Error & { status?: number }) => e.status === 409 && /PRD comes first/.test(e.message));
    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'start'), (e: Error & { status?: number }) => e.status === 409 && /PRD comes first/.test(e.message));
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'approve'), (e: Error & { status?: number }) => e.status === 409);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'rerun'), (e: Error & { status?: number }) => e.status === 409 && /not run yet/.test(e.message));
    await assert.rejects(w.pipeline.answer(w.id, 'screens', 'mockups'), (e: Error & { status?: number }) => e.status === 409);
    await assert.rejects(w.pipeline.answer(w.id, 'brand', '2'), (e: Error & { status?: number }) => e.status === 409);
    await assert.rejects(w.pipeline.answer(w.id, 'nope', 'start'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'merge'), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'skip'), (e: Error & { status?: number }) => e.status === 400, 'the go-ahead is gone');
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'start', 5), (e: Error & { status?: number }) => e.status === 400);
    await assert.rejects(w.pipeline.answer('missing-idea', 'prd', 'start'), (e: Error & { status?: number }) => e.status === 404);
    await w.pipeline.startNext(w.id);
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'start'), /already running/);
    w.write('docs/PRD.md', 'too short');
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working', 'a trivial file is not a PRD');
  });

  it('a real blocker still reaches you: a run whose agent went away fails with a Retry card; Retry runs it again', async () => {
    const w = new World();
    w.pipeline.start(60_000);
    w.pipeline.stop();
    await w.pipeline.startNext(w.id);
    w.planner = 'pl-gone';
    w.status.set('pl-1', 'gone');
    w.home = new IdeasHome({ dir: () => w.dir, home: w.homeDir, agentPanes: () => new Map() });
    w.pipeline = new IdeaPipeline(w.deps());
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'failed');
    const card = w.card('prd')!;
    assert.equal(card.workspaceId, IDEAS_ATTENTION_SCOPE);
    assert.deepEqual(card.actions, ['retry']);
    assert.ok(w.events.some((e) => e.type === 'attention' && e.workspaceId === IDEAS_ATTENTION_SCOPE && e.items.some((i) => i.id === card.id)));
    w.status.set('pl-gone', 'idle');
    await w.pipeline.answer(w.id, 'prd', 'retry');
    assert.equal(w.item('prd').status, 'working');
    assert.equal(w.lastPrompt().pane, 'pl-gone');
    assert.equal(w.card('prd'), undefined);
  });

  it('a step whose agent cannot start (Codex missing) fails with a Retry card instead of retrying every tick', async () => {
    const w = new World(legacyIdeaMd('Kit', 'A kit.').replace('- [ ] PRD', '- [x] PRD'));
    const deps = w.deps();
    let tries = 0;
    deps.codex = async () => {
      tries++;
      throw new Error('codex is not installed');
    };
    w.pipeline = new IdeaPipeline(deps);
    await w.pipeline.tick();
    await w.pipeline.tick();
    assert.equal(tries, 1);
    assert.equal(w.item('brand').status, 'failed');
    assert.match(w.card('brand')!.summary, /codex is not installed/);
    assert.equal(w.item('flows').status, 'working', 'the other branch keeps going');
  });

  it('resumes after a restart: a live Codex pane is watched again, never started twice', async () => {
    const w = new World(legacyIdeaMd('Kit', 'A kit.').replace(/- \[ \] (PRD|User flows|Screens)/g, '- [x] $1'));
    await w.pipeline.answer(w.id, 'brand', 'start');
    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'start'), /already running/);
    assert.equal(w.codexJobs.length, 1);
    const restarted = new IdeaPipeline(w.deps());
    await restarted.tick();
    assert.equal(w.codexJobs.length, 1);
    w.writeBrand(['A', 'B', 'C']);
    w.status.set('cx-1', 'idle');
    await restarted.tick();
    assert.equal(w.codexJobs.length, 1);
    assert.equal(w.item('brand').status, 'done');
  });

  it('answers a Retry card through /attention/outcome and a quick reply in the idea chat', async () => {
    const w = new World();
    w.pipeline.start(60_000);
    w.pipeline.stop();
    updateStoredIdea(w.id, { items: { prd: { status: 'failed', detail: 'It stopped.' } } });
    w.pipeline.publishCards(true);
    const card = w.pipeline.list().find((c) => c.id === `idea:${w.id}:prd`)!;
    assert.ok(card);
    assert.equal(await w.pipeline.replyToCard(w.id, 'just chatting'), null);
    assert.equal(await w.pipeline.replyToCard('other-idea', `Re: ${card.title} (approval ${card.id}) — Retry`), null);
    const out = await w.pipeline.replyToCard(w.id, `Re: ${card.title} (approval ${card.id}) — Retry`);
    assert.equal(out?.item, 'prd');
    assert.equal(w.item('prd').status, 'working');

    updateStoredIdea(w.id, { items: { prd: { status: 'failed' } } });
    await ideaCards.decide!(`idea:${w.id}:prd`, 'retry', null);
    assert.equal(w.item('prd').status, 'working');
    await assert.rejects(ideaCards.decide!(`idea:${w.id}:screens`, 'acknowledge', null), (e: Error & { status?: number }) => e.status === 400);
  });
});

// ---- Research → PRD → flows → screens → Landing page → Brand & design system --------------------------------------

const TOKENS = JSON.stringify({ name: 'Lumen', tagline: 'Light work', color: { ink: '#101820', accent: '#FF5A1F', paper: '#FAF7F2' }, font: { display: 'Fraunces', body: 'Inter' }, space: { 1: '4px', 2: '8px' }, radius: { md: '12px' }, motion: { duration: { base: '240ms' }, easing: { out: 'cubic-bezier(.2,.8,.2,1)' } } });

/** What the stub planning agent writes for the new steps: the landing page and the design system. */
function writeLanding(w: World, shotBytes = PNG) {
  w.write('landing/LANDING.md', LONG('Landing page', '\nStack: Next.js, static export.\n'));
  w.write('landing/app/page.tsx', 'export default function Page() { return null; }\n');
  w.write('landing/node_modules/next/package.json', '{}');
  w.write('landing/public/hero.png', PNG);
  w.write('landing/shots/desktop.png', shotBytes);
  w.write('landing/shots/mobile.png', PNG);
}
function writeDesignSystem(w: World) {
  w.write('design/brand/DESIGN.md', LONG('Design system', '\n## Colour\n- Ink #101820\n'));
  w.write('design/brand/tokens.json', TOKENS);
  w.write('design/brand/tokens.css', ':root { --color-ink: #101820; }\n');
}

/** `autoAgents` for an idea with every step: the planning agent also builds the landing page and the design system. */
function autoAgentsAll(w: World) {
  const deps = w.deps();
  const write = (text: string) => {
    if (/Draw 3 logo options for the brand|Make 3 distinct logo/.test(text)) return w.writeBrand(['Lumen', 'Lumen', 'Lumen'], undefined, 3);
    if (/Derive this idea's brand from its landing page/.test(text)) return writeDesignSystem(w);
    if (/Invoke the \/awwwards skill/.test(text)) return writeLanding(w);
    const file = /into `([^`]+\.md)`|in `([^`]+\.md)`/.exec(text);
    const rel = file?.[1] ?? file?.[2];
    if (rel) w.write(rel, rel.endsWith('SCREENS.md') ? SCREENS : LONG(rel));
  };
  deps.prompt = async (pane, text) => {
    w.prompts.push({ pane, text });
    write(text);
  };
  deps.codex = async (_id, _root, label, prompt) => {
    const pane = `cx-${w.codexJobs.length + 1}`;
    w.codexJobs.push({ pane, label, prompt });
    w.status.set(pane, 'idle');
    write(prompt);
    return pane;
  };
  w.pipeline = new IdeaPipeline(deps);
  return w;
}

/** A new idea (all six items) with everything up to `upTo` already done in IDEA.md and on disk. */
function doneUpTo(upTo: 'screens' | 'landing') {
  let md = newIdeaMd('Kit', 'A kit.').replace(/- \[ \] (Research|PRD|User flows|Screens)/g, '- [x] $1');
  if (upTo === 'landing') md = md.replace('- [ ] Landing page', '- [x] Landing page');
  const w = new World(md);
  for (const f of ['research/RESEARCH.md', 'docs/PRD.md', 'docs/FLOWS.md']) w.write(f, LONG(f), PAST);
  w.write('docs/SCREENS.md', SCREENS, PAST);
  if (upTo === 'landing') writeLanding(w);
  return w;
}

describe('idea pipeline: Research and Landing page, and a brand derived from the landing page', () => {
  it('a new idea runs all 6 steps back to back, in order: Research → PRD → flows → screens → Landing page → Brand & design system', async () => {
    const w = autoAgentsAll(new World(newIdeaMd('Pocket Coach', 'A tiny coach in your pocket.')));
    assert.deepEqual(w.idea().items.map((i) => [i.id, i.label]), [
      ['research', 'Research'],
      ['prd', 'PRD'],
      ['flows', 'User flows'],
      ['screens', 'Screens'],
      ['landing', 'Landing page'],
      ['brand', 'Brand & design system'],
    ]);
    // Starting the idea: Research goes in the planning agent's first message, before any PRD.
    const kick = w.pipeline.kickoff(w.id)!;
    assert.match(kick.prompt, /Research\] Before any PRD/);
    assert.match(kick.prompt, /research\/RESEARCH\.md/);
    await kick.started(w.planner);
    w.write('research/RESEARCH.md', LONG('Research'));
    const cardsSeen: string[] = [];
    for (let i = 0; i < 12 && w.idea().done < 6; i++) {
      await w.pipeline.tick();
      cardsSeen.push(...w.cards().map((c) => c.id));
    }
    const idea = w.idea();
    assert.equal(idea.done, 6, idea.items.map((i) => `${i.id}:${i.status}`).join(' '));
    assert.deepEqual(cardsSeen, [], 'no approval gates, no cards');
    // One after the other, each committed as it finished; the design system before its logos.
    assert.deepEqual(
      w.commits.map((c) => c.message),
      ['idea: Research done', 'idea: PRD done', 'idea: User flows done', 'idea: Screens done', 'idea: Landing page done', 'idea: Design system', 'idea: Brand & design system done'],
    );
    // The planning agent was asked for each in that order; only the logos went to Codex.
    const asked = w.prompts.map((p) => /^\[Shephrd · [^·]+ · ([^\]]+)\]/.exec(p.text)?.[1]);
    assert.deepEqual(asked, ['PRD', 'User flows', 'Screens', 'Landing page', 'Brand & design system']);
    assert.ok(w.prompts.every((p) => p.pane === w.planner));
    assert.equal(w.codexJobs.length, 1);
    assert.match(w.codexJobs[0]!.prompt, /Draw 3 logo options for the brand in `design\/brand\/DESIGN\.md`/);
    // Published: each doc, the landing shots, the design system.
    assert.deepEqual(w.published.map((p) => p.path), ['research/RESEARCH.md', 'docs/PRD.md', 'docs/FLOWS.md', 'docs/SCREENS.md', 'landing/shots', 'design/brand/DESIGN.md']);
    assert.match(w.ideaMd(), /- \[x\] Landing page — landing\//);
    assert.match(w.ideaMd(), /- \[x\] Brand & design system — design\/brand\//);
    assert.equal(idea.brandChoice, 3);
    assert.match(fs.readFileSync(path.join(w.root, 'design/brand/CHOSEN.md'), 'utf8'), /# Chosen brand: Lumen/);
  });

  it('the research feeds the PRD: its prompt names RESEARCH.md and builds on it', async () => {
    const w = new World(newIdeaMd('Kit', 'A kit.').replace('- [ ] Research', '- [x] Research'));
    w.write('research/RESEARCH.md', LONG('Research'), PAST);
    // The PRD waits on the research and nothing else.
    assert.deepEqual(depsOf(w.idea(), 'prd'), ['research']);
    assert.deepEqual(ITEM_DEPS, { research: [], prd: ['research'], flows: ['prd'], screens: ['flows'], landing: ['screens'], brand: ['landing'] });
    await w.pipeline.tick();
    assert.equal(w.item('prd').status, 'working');
    const prd = w.lastPrompt().text;
    assert.match(prd, /Write the PRD for this idea into `docs\/PRD\.md`/);
    assert.match(prd, /the research in `research\/RESEARCH\.md`/);
    assert.match(prd, /Build on `research\/RESEARCH\.md`: its users, pains and jobs to be done shape Problem and Users/);
    // An older idea's PRD has no research to build on, and waits on nothing.
    const old = new World();
    assert.deepEqual(depsOf(old.idea(), 'prd'), []);
    assert.doesNotMatch(prdPrompt({ id: 'x', name: 'X', pitch: '' }, 'docs/PRD.md'), /research/i);
    // The research prompt itself: competitors, positioning gaps, users, pains, jobs to be done, sources.
    const r = researchPrompt({ id: 'x', name: 'X', pitch: '' }, 'research/RESEARCH.md');
    for (const want of [/Competitors/, /Positioning gaps/, /Target users/, /Pains/, /Jobs to be done/, /Sources/, /No invented quotes/]) assert.match(r, want);
  });

  it('the landing page runs after Screens with /awwwards, from every earlier doc; it counts only with LANDING.md and a real screenshot', async () => {
    const w = doneUpTo('screens');
    await w.pipeline.tick();
    assert.equal(w.item('landing').status, 'working');
    assert.match(w.item('landing').detail ?? '', /building the landing page in landing\/ with \/awwwards/);
    const text = w.lastPrompt().text;
    assert.match(text, /Invoke the \/awwwards skill \(the Skill tool, skill `awwwards`\)/);
    assert.match(text, /Do not improvise a landing page without it/);
    for (const doc of ['research/RESEARCH.md', 'docs/PRD.md', 'docs/FLOWS.md', 'docs/SCREENS.md']) assert.ok(text.includes(`\`${doc}\``), doc);
    assert.match(text, /landing\/shots\/desktop\.png/);
    assert.match(text, /Never run a dev server on port 3000/);
    assert.match(text, /under 8 MB/);
    // LANDING.md alone (or an old screenshot) is not enough.
    w.write('landing/LANDING.md', LONG('Landing'));
    w.write('landing/shots/desktop.png', PNG, PAST);
    await w.pipeline.tick();
    assert.equal(w.item('landing').status, 'working');
    assert.equal(landingDone(w.root, 'landing/', null), true);
    // Built: checked, .gitignore added, a gallery written and the shots published; the brand starts next.
    writeLanding(w);
    await w.pipeline.tick();
    const landing = w.item('landing');
    assert.equal(landing.status, 'done');
    assert.deepEqual(landing.files, ['landing/LANDING.md', 'landing/shots/desktop.png', 'landing/shots/index.html', 'landing/shots/mobile.png'], 'source, node_modules and public assets stay out');
    assert.deepEqual(landing.media?.map((u) => u.split('/files/')[1]), ['landing/shots/desktop.png', 'landing/shots/mobile.png']);
    assert.ok(landing.artifactId);
    assert.equal(fs.readFileSync(path.join(w.root, 'landing/.gitignore'), 'utf8'), LANDING_GITIGNORE);
    assert.match(LANDING_GITIGNORE, /^node_modules\/$/m);
    const gallery = fs.readFileSync(path.join(w.root, 'landing/shots/index.html'), 'utf8');
    assert.match(gallery, /src="desktop\.png"/);
    assert.match(gallery, /src="mobile\.png"/);
    assert.deepEqual(w.published.at(-1), { path: 'landing/shots', title: 'Kit — landing page', kind: 'mockup', summary: 'The landing page of "Kit" (landing/), built with /awwwards' });
    const commit = w.commits.find((c) => c.message === 'idea: Landing page done')!;
    assert.ok(commit.files.includes('landing'), 'the whole folder, under its .gitignore');
    assert.equal(w.item('brand').status, 'working');
  });

  it('the landing step fails loudly when the awwwards skill is not installed, builds nothing, and Retry runs once it is', async () => {
    const w = doneUpTo('screens');
    let present = false;
    w.pipeline = new IdeaPipeline({ ...w.deps(), skillPresent: (name) => name === 'awwwards' && present });
    const before = w.prompts.length;
    await w.pipeline.tick();
    const landing = w.item('landing');
    assert.equal(landing.status, 'failed');
    assert.match(landing.detail ?? '', /^awwwards skill not installed/);
    assert.equal(landing.detail, LANDING_SKILL_ERROR);
    assert.equal(w.prompts.length, before, 'no agent was prompted');
    // Failed stays failed on later ticks (no retry loop), and the brand does not start.
    await w.pipeline.tick();
    assert.equal(w.item('landing').status, 'failed');
    assert.equal(w.item('brand').status, 'todo');
    present = true;
    await w.pipeline.answer(w.id, 'landing', 'retry');
    assert.equal(w.item('landing').status, 'working');
    assert.match(w.lastPrompt().text, /Invoke the \/awwwards skill/);
  });

  it('keeps under the 25 MB publish limit: shots over it are not published, and the step still finishes', async () => {
    const w = doneUpTo('screens');
    await w.pipeline.tick();
    const max = ARTIFACT_LIMITS.bytes;
    ARTIFACT_LIMITS.bytes = 100;
    try {
      writeLanding(w, Buffer.concat([PNG, Buffer.alloc(200, 2)]));
      await w.pipeline.tick();
    } finally {
      ARTIFACT_LIMITS.bytes = max;
    }
    const landing = w.item('landing');
    assert.equal(landing.status, 'done');
    assert.equal(landing.artifactId, null);
    assert.match(landing.detail ?? '', /Screenshots not published: .* MB is over the 0 MB limit\. Open them here\./);
    assert.ok(!w.published.some((p) => p.path === 'landing/shots'));
    assert.equal(landing.media?.length, 2, 'still shown on the Ideas page');
    // A failed publish (the real publisher returns null) is handled the same way.
    const v = doneUpTo('screens');
    const deps = v.deps();
    deps.publish = () => null;
    v.pipeline = new IdeaPipeline(deps);
    await v.pipeline.tick();
    writeLanding(v);
    await v.pipeline.tick();
    assert.equal(v.item('landing').status, 'done');
    assert.match(v.item('landing').detail ?? '', /the publish failed/);
  });

  it('the brand step reads the landing page: a design system first (DESIGN.md + tokens), then logos matched to it', async () => {
    const w = doneUpTo('landing');
    assert.deepEqual(depsOf(w.idea(), 'brand'), ['landing']);
    await w.pipeline.tick();
    // Landing is done on disk: the brand starts on the planning agent, from the landing page.
    const brand = getStoredIdea(w.id)?.items?.brand;
    assert.equal(brand?.status, 'working');
    assert.equal(brand?.phase, 'system');
    assert.equal(brand?.paneId, w.planner);
    assert.equal(w.codexJobs.length, 0, 'no logos before the design system');
    const text = w.lastPrompt().text;
    assert.match(text, /Derive this idea's brand from its landing page in `landing\/`/);
    assert.match(text, /Extract, don't invent: read the page's source/);
    assert.match(text, /landing\/shots\/desktop\.png/);
    for (const want of [/Colour/, /Typography/, /Spacing/, /Radii/, /Motion/, /Name & voice/, /tokens\.json/, /tokens\.css/]) assert.match(text, want);
    assert.match(w.item('brand').detail ?? '', /extracting the brand and design system from landing\//);
    // Not until all three are there and valid.
    w.write('design/brand/DESIGN.md', LONG('Design system'));
    w.write('design/brand/tokens.json', '{"name": "Lumen", "color": {"ink": "not a colour"}}');
    w.write('design/brand/tokens.css', ':root{}');
    await w.pipeline.tick();
    assert.equal(w.codexJobs.length, 0);
    assert.equal(designSystemDone(w.root, null), false);
    writeDesignSystem(w);
    await w.pipeline.tick();
    // Written: DESIGN.md published as the item's artifact, committed, and Codex draws logos in that brand.
    assert.deepEqual(w.published.at(-1)?.path, 'design/brand/DESIGN.md');
    assert.ok(w.commits.some((c) => c.message === 'idea: Design system' && c.files.join() === DESIGN_SYSTEM_FILES.join()));
    assert.equal(w.codexJobs.length, 1);
    const logos = w.codexJobs[0]!.prompt;
    assert.match(logos, /Draw 3 logo options for the brand in `design\/brand\/DESIGN\.md` \(tokens in `design\/brand\/tokens\.json`\)/);
    assert.match(logos, /The brand is set: use the product name, palette, type and voice/);
    assert.doesNotMatch(logos, /proposes its own new product name/);
    assert.equal(getStoredIdea(w.id)?.items?.brand?.phase, 'logos');
    assert.match(w.item('brand').detail ?? '', /logo options in the design system/);
    assert.notEqual(w.item('brand').artifactId, null);
    w.writeBrand(['Lumen', 'Lumen', 'Lumen'], undefined, 1);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    const done = w.item('brand');
    assert.equal(done.status, 'done');
    assert.ok(done.files.includes('design/brand/DESIGN.md') && done.files.includes('design/brand/tokens.json'));
    assert.equal(readTokens(path.join(w.root, 'design/brand/tokens.json'))?.name, 'Lumen');
    assert.deepEqual(readTokens(path.join(w.root, 'design/brand/tokens.json'))?.colors, ['#101820', '#FF5A1F', '#FAF7F2']);
  });

  it('brand halves: a logo run that cannot start fails with Retry and retries only the logos; re-roll redraws logos, re-run redoes the system', async () => {
    const w = doneUpTo('landing');
    const deps = w.deps();
    deps.codex = async () => {
      throw new Error('codex is not installed');
    };
    w.pipeline = new IdeaPipeline(deps);
    await w.pipeline.tick();
    writeDesignSystem(w);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'failed');
    assert.match(w.item('brand').detail ?? '', /The design system is written, but the logos could not start: codex is not installed/);
    assert.ok(w.card('brand'));
    // Retry: the logos again, on Codex; the planning agent is not asked to redo the design system.
    w.pipeline = new IdeaPipeline(w.deps());
    const asked = w.prompts.length;
    await w.pipeline.answer(w.id, 'brand', 'retry');
    assert.equal(w.prompts.length, asked);
    assert.equal(w.codexJobs.length, 1);
    w.writeBrand(['Lumen', 'Lumen', 'Lumen']);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    // Re-roll: new logos in the same design system.
    await w.pipeline.answer(w.id, 'brand', 'reroll');
    assert.equal(getStoredIdea(w.id)?.items?.brand?.phase, 'logos');
    assert.equal(w.prompts.length, asked, 'the design system stays');
    assert.equal(w.codexJobs.length, 2);
    assert.match(w.codexJobs[1]!.prompt, /The user wants 3 new marks/);
    // Re-run with a note: the design system again, on the planning agent, with the note.
    w.status.set('cx-2', 'idle');
    w.writeBrand(['Lumen', 'Lumen', 'Lumen']);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    await w.pipeline.answer(w.id, 'brand', 'redirect', 'Warmer, less corporate.');
    assert.equal(getStoredIdea(w.id)?.items?.brand?.phase, 'system');
    assert.equal(w.lastPrompt().pane, w.planner);
    assert.match(w.lastPrompt().text, /Warmer, less corporate\./);
    assert.match(w.lastPrompt().text, /Derive this idea's brand from its landing page/);
  });

  it('refuses steps out of order, and steps an older idea does not have', async () => {
    const w = new World(newIdeaMd('Kit', 'A kit.'));
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'start'), /PRD: Research comes first/);
    await assert.rejects(w.pipeline.answer(w.id, 'landing', 'start'), /Landing page: Screens comes first/);
    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'start'), /Brand & design system: Landing page comes first/);
    const old = new World();
    await assert.rejects(old.pipeline.answer(old.id, 'research', 'start'), (e: Error & { status?: number }) => e.status === 409 && /no such step/.test(e.message));
    await assert.rejects(old.pipeline.answer(old.id, 'landing', 'start'), /no such step/);
    // An older idea never grows the new steps: its checklist, labels and brand deps are as they were.
    assert.deepEqual(old.idea().items.map((i) => i.id), ['prd', 'flows', 'screens', 'brand']);
    assert.equal(old.item('brand').label, 'Logo & branding');
    assert.deepEqual(depsOf(old.idea(), 'brand'), ['prd']);
  });

  it('prompts: the landing page keeps shots small and says no port 3000; the design system lists every token group', () => {
    const idea = { id: 'x', name: 'Kit', pitch: 'A kit.' };
    const l = landingPrompt(idea, 'landing/', { research: 'research/RESEARCH.md', prd: 'docs/PRD.md', screens: 'docs/SCREENS.md' });
    assert.match(l, /Shephrd publishes that folder, and a publish over 25 MB is refused/);
    assert.match(l, /"Kit" is a working title/);
    const d = designSystemPrompt(idea, 'landing/');
    assert.match(d, /"fontSize"/);
    assert.match(d, /"motion": \{"duration"/);
    assert.match(d, /"voice"/);
    assert.match(d, /Do not change the landing page/);
    assert.match(brandPrompt(idea, { prd: null, system: 'design/brand/DESIGN.md' }), /differ only in the mark's concept/);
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
      assert.equal(w.item('prd').status, 'done');
      const cards = (await (await fetch(`${base}/attention/ideas`)).json()) as AttentionItem[];
      assert.deepEqual(cards.filter((c) => c.ideaId === w.id), []);
      const rerun = await post(`/ideas/${w.id}/answer`, { item: 'prd', choice: 'rerun' });
      assert.equal(rerun.status, 200);
      assert.equal(w.item('prd').status, 'working');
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

describe('brand stage: other layouts, stuck, recheck', () => {
  /** A legacy idea whose brand step has started on Codex (pane `cx-1`, still working). */
  async function brandWorld(opts: { now?: () => number } = {}) {
    const w = new World(legacyIdeaMd('Kit', 'A kit.').replace(/- \[ \] (PRD|User flows|Screens)/g, '- [x] $1'));
    if (opts.now) {
      const deps = w.deps();
      deps.now = opts.now;
      deps.brandIdleMs = 20 * 60_000;
      w.pipeline = new IdeaPipeline(deps);
    }
    await w.pipeline.startNext(w.id);
    assert.equal(w.item('brand').status, 'working');
    return w;
  }
  const bytes = (root: string) => Object.fromEntries(Object.entries(snapshot(root)).filter(([f]) => f.startsWith('design/')));

  it("Emberline's layout (01-thread/ 02-index/ 03-banked/) completes on the next tick from the files already there, with no redraw", async () => {
    const w = await brandWorld();
    writeEmberline(w.root, PAST);
    const before = bytes(w.root);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done', w.item('brand').detail ?? '');
    assert.equal(w.codexJobs.length, 1, 'nothing was redrawn');
    assert.equal(w.idea().brandChoice, 1);
    assert.deepEqual(w.idea().brandOptions?.map((o) => o.name), ['Thread', 'Index', 'Banked']);
    assert.match(fs.readFileSync(path.join(w.root, 'design/brand/CHOSEN.md'), 'utf8'), /# Chosen brand: Thread/);
    for (const [f, hex] of Object.entries(before)) assert.equal(fs.readFileSync(path.join(w.root, f)).toString('hex'), hex, `${f} kept`);
    assert.ok(isPng(path.join(w.root, 'design/brand/option-3/logo.png'), null));
  });

  it("Pickle Swap's layout (loose SVGs and logo-options.html) completes the same way", async () => {
    const w = await brandWorld();
    writePickleSwap(w.root, PAST);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done', w.item('brand').detail ?? '');
    assert.equal(w.codexJobs.length, 1);
    assert.deepEqual(w.idea().brandOptions?.map((o) => o.name), ['Gherkin Stamp', 'Jar Lid', 'Swap Arrows']);
    assert.ok(fs.existsSync(path.join(w.root, 'design/brand/gherkin-stamp.svg')), 'the original SVG stays');
    assert.ok(w.idea().brandOptions?.[0]?.logoUrl?.endsWith('option-1/logo.png'));
  });

  it('the canonical layout is untouched: no normalised marker, same bytes', async () => {
    const w = await brandWorld();
    writeCanonical(w.root);
    const before = bytes(w.root);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    assert.equal(w.idea().brandChoice, 2, 'the recommended one');
    for (const [f, hex] of Object.entries(before)) assert.equal(fs.readFileSync(path.join(w.root, f)).toString('hex'), hex);
  });

  it('a Codex tab that was closed (pane gone) still completes from another layout', async () => {
    const w = await brandWorld();
    writeEmberline(w.root, PAST);
    w.status.set('cx-1', 'gone');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
  });

  it('a brand item already failed ("its agent stopped") completes on the next tick once its files are normalised', async () => {
    const w = await brandWorld();
    w.status.set('cx-1', 'gone');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'failed');
    writePickleSwap(w.root, PAST);
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'done');
    assert.equal(w.idea().brandOptions?.length, 3);
  });

  it('no progress for 20 minutes: "stuck: expected X, found Y" with the real paths and a re-check that completes it once the files are there', async () => {
    let now = Date.now();
    const w = await brandWorld({ now: () => now });
    fs.mkdirSync(path.join(w.root, 'design/brand'), { recursive: true });
    fs.writeFileSync(path.join(w.root, 'design/brand/sketch.svg'), svg('#123456'));
    fs.writeFileSync(path.join(w.root, 'design/brand/notes.txt'), 'x');
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'working', 'a live run is left alone');
    now += 19 * 60_000;
    await w.pipeline.tick();
    assert.equal(w.item('brand').status, 'working');
    now += 2 * 60_000;
    await w.pipeline.tick();
    const it = w.item('brand');
    assert.equal(it.status, 'failed');
    assert.equal(it.stuck?.expected, BRAND_EXPECTED);
    assert.ok(it.stuck?.found.includes('design/brand/sketch.svg') && it.stuck.found.includes('design/brand/notes.txt'), 'the actual paths');
    assert.ok(it.stuck?.found.includes('design/brand/option-1/logo.png'), 'what normalising made of the one SVG');
    assert.match(it.detail ?? '', /^Stuck: expected design\/brand\/option-\{1,2,3\}\/\{brand\.json,logo\.png\}; found .*sketch\.svg/);

    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'recheck'), (e: Error & { status?: number }) => e.status === 409 && /stuck: expected design\/brand\/option-\{1,2,3\}.*found .*sketch\.svg/.test(e.message));
    fs.writeFileSync(path.join(w.root, 'design/brand/two.svg'), svg('#654321'));
    fs.writeFileSync(path.join(w.root, 'design/brand/three.svg'), svg('#abcdef'));
    const r = await w.pipeline.answer(w.id, 'brand', 'recheck');
    assert.equal(r.ok, true);
    assert.equal(w.item('brand').status, 'done');
    assert.equal(w.item('brand').stuck ?? null, null);
    assert.equal(w.codexJobs.length, 1, 'no redraw');
  });

  it('recheckIdea (a report from the idea\'s job pane) completes the brand at once from the files that are there, and names the stage', async () => {
    const w = await brandWorld();
    writeEmberline(w.root, PAST);
    w.status.set('cx-1', 'idle');
    assert.equal(w.item('brand').status, 'working', 'no tick has run yet');
    const stage = await w.pipeline.recheckIdea(w.id);
    assert.equal(w.item('brand').status, 'done', w.item('brand').detail ?? '');
    assert.equal(stage, null, 'nothing left running');
    assert.equal(w.codexJobs.length, 1, 'nothing was redrawn');
  });

  it('recheckIdea on a run that is not finished names that stage and leaves it running', async () => {
    const w = await brandWorld();
    assert.equal(await w.pipeline.recheckIdea(w.id), 'Logo & branding');
    assert.equal(w.item('brand').status, 'working');
  });

  it('recheckIdea x3 concurrently with a tick on a running stage: idempotent, no redraw', async () => {
    const w = await brandWorld();
    const r = await Promise.all([w.pipeline.recheckIdea(w.id), w.pipeline.recheckIdea(w.id), w.pipeline.tick().then(() => w.pipeline.recheckIdea(w.id))]);
    assert.deepEqual(r, ['Logo & branding', 'Logo & branding', 'Logo & branding']);
    assert.equal(w.codexJobs.length, 1);
    assert.equal(w.item('brand').status, 'working');
  });

  it('recheck validates: only the brand, only a running or failed one', async () => {
    const w = await brandWorld();
    await assert.rejects(w.pipeline.answer(w.id, 'prd', 'recheck'), /recheck is for Logo & branding/);
    writeCanonical(w.root);
    w.status.set('cx-1', 'idle');
    await w.pipeline.tick();
    await assert.rejects(w.pipeline.answer(w.id, 'brand', 'recheck'), (e: Error & { status?: number }) => e.status === 409 && /already done/.test(e.message));
  });

  it('the stuck state is cleared when the logos are drawn again', async () => {
    let now = Date.now();
    const w = await brandWorld({ now: () => now });
    now += 25 * 60_000;
    await w.pipeline.tick();
    assert.equal(w.item('brand').stuck?.found.length, 0);
    assert.match(w.item('brand').detail ?? '', /found nothing/);
    await w.pipeline.answer(w.id, 'brand', 'retry');
    assert.equal(w.item('brand').status, 'working');
    assert.equal(w.item('brand').stuck ?? null, null);
  });

  it('the logo prompts name the folders and say an SVG alone does not count', () => {
    const idea = { id: 'x', name: 'Kit', pitch: 'A kit.' };
    for (const p of [brandPrompt(idea, { prd: null }), brandPrompt(idea, { prd: null, system: 'design/brand/DESIGN.md' })]) {
      assert.match(p, /design\/brand\/option-1\/`, `option-2\/`, `option-3\//);
      assert.match(p, /A drawn SVG alone does not count/);
      assert.match(p, /ls design\/brand\/option-\*\//);
    }
  });
});
