import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentStatus, AttentionItem, AttentionMedia, Idea, IdeaBrandOption, IdeaItem, IdeaItemId, IdeaProgress, PublishArtifactRequest, ScreenPrompt, ServerEvent } from '@shephrd/shared';
import { escapeHtml } from '../artifacts/markdown.ts';
import { LIMITS as ARTIFACT_LIMITS, publishArtifact } from '../artifacts/store.ts';
import type { Fleet } from '../fleet.ts';
import { closeTab, createTab, deliverWhenReady, getSnapshot, stampPane } from '../herdr/client.ts';
import { IDEAS_ROLE, ROLE_TOKEN } from '../herdr/model.ts';
import { launchArgs } from '../hierarchy/harness.ts';
import { freeAgentName } from '../tabs/new-tab.ts';
import { ideaCards } from '../workspace-agent/attention.ts';
import { startWhenShellReady } from '../workspace-agent/sessions.ts';
import { IDEA_JOB_TOKEN, acceptIdeaFolderTrust, answerOwnStartupPrompt, ensureIdeasWorkspace, ideaChecklist, startIdeaAgent, type IdeaChecklistHooks } from './agent.ts';
import { stuckPrompts } from '../prompts/stuck.ts';
import { LOGO_OPTIONS, codexBilling, estimate, estimateLine } from './estimate.ts';
import { IDEA_ITEMS, parseIdeaMd, setChecked } from './idea-md.ts';
import { IdeaError, ideaFileUrl, ideasHome, type IdeasHome } from './home.ts';
import { MOCKUP_SIZE, brandPrompt, chosenMd, designSystemPrompt, itemPrompt, landingFiles, mockupFormat, mockupsPrompt, nudgePrompt, parseScreens, redirectPrompt, type MockupFormat, type PromptIdea, type ScreenEntry } from './prompts.ts';
import { getStoredIdea, updateStoredIdea, type StoredIdea, type StoredItem } from './store.ts';
import { DESIGN_PREVIEW, ensurePreview } from './preview.ts';
import { BRAND_EXPECTED, brandFound, brandNewest, normalizeBrand } from './brand-normalize.ts';
import { requiredSkillPresent } from '../skills/required.ts';

/**
 * The idea checklist pipeline (#79): Research → PRD → User flows → Screens → Landing page → Brand & design system. Once
 * an idea is started it runs back to back with no pre-approval: each item starts the moment the items it depends on are
 * done (`ITEM_DEPS`, one after the other, all on the planning agent but the logos), and an item is checked (`[x]` in
 * IDEA.md, `setChecked`) as soon as its output exists. An idea made before Research and Landing page existed has no
 * line for them in IDEA.md, so it has only its four items (idea-md.ts `itemsOf`), never runs the new ones, and keeps
 * the older brand step (three logo directions from the PRD, starting beside flows: `LEGACY_DEPS`). Review is optional:
 * you can open any item's artifact, edit its files, re-run it (`rerun`, or `redirect` with a note) or switch the brand
 * afterwards. Only real blockers reach "Needs you": a run whose agent stopped or could not start (a Retry card), and
 * an agent stuck on a terminal prompt (`stuck:` cards).
 *
 * - **Research, PRD, flows, screens** are written by the idea's planning agent (Claude Code, `agent.ts`) into the path
 *   IDEA.md names (`research/RESEARCH.md`, `docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md` by default); the PRD is
 *   asked to build on the research. An item runs when its dependencies are done (or you
 *   start it: `start`, or `POST /ideas/:id/pipeline`); and when the planning agent writes the next item's file on its
 *   own, that is picked up too. The output counts once the file is non-trivial (> 300 bytes; SCREENS.md needs at least
 *   one `## S01 — Name` heading) **and** the agent is idle; for a run Shephrd asked for, the file must also have been
 *   written after it asked. Never on the agent's word alone. The file is published as an artifact and the item is done.
 *   An agent that goes idle without its file is nudged once (`NUDGE_AFTER_MS`) to decide for itself and write it.
 * - **Landing page**: the planning agent builds it with the `/awwwards` skill in `landing/` (IDEA.md's path), from the
 *   research, PRD, flows and screens. It counts once `landing/LANDING.md` and a real PNG `landing/shots/desktop.png`
 *   are there (written since it was asked) and the agent is idle. Shephrd adds a `landing/.gitignore` when there is
 *   none (node_modules, build output), writes `landing/shots/index.html` and publishes `landing/shots` as an artifact,
 *   unless the shots are over the artifact size limit (`ARTIFACT_LIMITS.bytes`, 25 MB): then it is not published and
 *   the item says so. The screenshots are the item's `media`, shown on the Ideas page.
 * - **Screen mockups** (optional, `mockups` once Screens is done): a Codex tab draws `design/screens/<S01>-<slug>.png` per
 *   screen with `$imagegen`; progress is the count of real PNGs written since it started (`IdeaItem.progress`); at the
 *   end `design/screens/index.html` (a gallery) is published as an artifact. They never block the checklist.
 * - **Brand & design system** (an idea with a landing page) runs in two halves (`StoredItem.phase`): `system`, the
 *   planning agent extracts the brand from the landing page into `design/brand/DESIGN.md`, `tokens.json` (valid JSON
 *   with at least one `#RRGGBB` colour) and `tokens.css` (`designSystemDone`; DESIGN.md is published as the item's
 *   artifact and committed), then `logos`, Codex drawing the logo options in that brand (`brandPrompt` with `system`).
 *   An older idea's brand step is the logos alone, as three directions from the PRD.
 * - **Logos**: a Codex tab writes `design/brand/option-{1,2,3}/{brand.json,brand.md,logo.png}`, one of them
 *   marked `"recommended": true`. When all three are there, the recommended one (else option 1) is applied:
 *   `design/brand/CHOSEN.md` (naming the alternatives), `brandChoice`, and the item is checked. `1`/`2`/`3` switch to
 *   another option later; `reroll` draws 3 new ones.
 *
 * Every finished item's files and IDEA.md are committed in the idea's repo, on `main` only (`idea: <item> done`).
 * State lives in IDEA.md (done) and the `ideas` store row (working / failed, panes, mockups), so a restart resumes: a run
 * whose pane is still alive is watched again, never started twice; an item left in `review` or behind the old brand
 * go-ahead by an earlier version simply continues. Cards are pushed as the SSE `attention` event for the Ideas scope
 * (`workspaceId: "ideas"`, each card with `ideaId`) and listed by `GET /attention/ideas`; answers come from
 * `POST /ideas/:id/answer`, `POST /attention/outcome` (retry on the card's id), or a quick-reply chat message to the
 * idea's agent.
 */

const run = promisify(execFile);

/** The "Needs you" scope of idea cards: `AttentionItem.workspaceId` and the `attention` event's `workspaceId`. */
export const IDEAS_ATTENTION_SCOPE = 'ideas';
/** The stamp on an idea's Codex panes (`<idea id>`): not `shephrd_idea`, which marks its planning agent. Defined in agent.ts. */
export { IDEA_JOB_TOKEN } from './agent.ts';
/** A Markdown output counts once it is over this many bytes. */
export const MIN_DOC_BYTES = 300;
/** Output written up to this long before a run was asked for still counts (clock and mtime granularity). */
const SLACK_MS = 1000;

/** An agent idle this long after it was asked, with no output, is nudged once to decide for itself and write it. */
export const NUDGE_AFTER_MS = 90_000;
/**
 * The brand's logos are stuck once nothing under `design/brand/` changed this long (and the options are still incomplete
 * after normalising what is there). Codex draws one `$imagegen` logo in about 2–5 minutes, so three take 10–15 at most
 * and a live run keeps writing files; 20 minutes outlasts the slowest run with slack, yet a stall shows the same session.
 */
export const BRAND_IDLE_MS = 20 * 60_000;

/**
 * What each item waits on before it starts on its own: one after the other. The brand comes last because it is derived
 * from the landing page; the screens come before the landing page so the page can show the real product.
 */
export const ITEM_DEPS: Record<IdeaItemId, readonly IdeaItemId[]> = { research: [], prd: ['research'], flows: ['prd'], screens: ['flows'], landing: ['screens'], brand: ['landing'] };
/** An older idea's (no landing page) brand step needs only the PRD, so it runs beside flows, as it always did. */
export const LEGACY_DEPS: Partial<Record<IdeaItemId, readonly IdeaItemId[]>> = { brand: ['prd'] };
/** The landing page's shots are published only under this size (the artifact limit). */
export const landingPublishMax = () => ARTIFACT_LIMITS.bytes;
/** What the brand step's first half writes, from the landing page. */
export const DESIGN_SYSTEM_FILES = ['design/brand/DESIGN.md', 'design/brand/tokens.json', 'design/brand/tokens.css'] as const;
/** Written into `landing/` when the agent left none: the page's dependencies and build output stay out of the repo. */
export const LANDING_GITIGNORE = ['node_modules/', '.next/', '.astro/', '.vercel/', '.turbo/', 'dist/', 'out/', 'build/', '.DS_Store', ''].join('\n');

export type IdeaChoice = 'start' | 'retry' | 'recheck' | 'rerun' | 'redirect' | 'mockups' | '1' | '2' | '3' | 'reroll' | 'approve' | 'approve-mockups';
/** `approve` / `approve-mockups` only finish an item an earlier version left in `review`. */
export const IDEA_CHOICES: readonly IdeaChoice[] = ['start', 'retry', 'recheck', 'rerun', 'redirect', 'mockups', '1', '2', '3', 'reroll', 'approve', 'approve-mockups'];

/** `POST /ideas/:id/answer` → this. */
export interface IdeaAnswerResult {
  ok: true;
  item: IdeaItemId;
  status: IdeaItem['status'];
  /** The pane the answer was sent to (an agent asked to redo something), if any. */
  sentTo: string | null;
}

/** What the pipeline needs from the world; tests pass fakes (no herdr, no Codex, no git identity needed). */
export interface PipelineDeps {
  home: Pick<IdeasHome, 'list' | 'get' | 'root' | 'dir' | 'check'>;
  /** The idea's planning agent pane, started when none runs. */
  planner(id: string): Promise<string>;
  /** A new Codex tab in the idea folder that gets `prompt` once it is ready; its pane. */
  codex(id: string, root: string, label: string, prompt: string): Promise<string>;
  /** Send an agent a message once it can take one. */
  prompt(paneId: string, text: string): Promise<void>;
  /** The pane's agent status; `gone` when the pane is not there; null when unknown (no herdr snapshot yet). */
  status(paneId: string): AgentStatus | 'gone' | null;
  /** Close a Codex tab that is done. */
  close(paneId: string): Promise<void>;
  /** Publish an idea file or folder as an artifact (republishing over `id`); its id, or null when it failed. */
  publish(root: string, req: PublishArtifactRequest): string | null;
  /** Commit `files` (idea-relative) in the idea's repo, on `main` only. */
  commit(root: string, files: string[], message: string): Promise<void>;
  billing(): ReturnType<typeof codexBilling>;
  /** Whether a skill the planning agent must invoke is installed (restoring it when it can). Absent: assumed installed. */
  skillPresent?(name: string): boolean;
  emit(ev: ServerEvent): void;
  now(): number;
  /** Override `BRAND_IDLE_MS` (tests). */
  brandIdleMs?: number;
  /**
   * An idea agent stuck on a terminal prompt (prompts/stuck.ts): read the prompt off a `blocked` pane, forget a pane
   * that isn't any more, and answer the idea's own startup screen (folder trust, Codex hook review) on its own pane
   * (agent.ts `answerOwnStartupPrompt`; true when it did). Absent in tests that don't need it: no stuck cards then.
   */
  stuck?: {
    observe(paneId: string, agent: string, opts?: { menuOnly?: boolean }): Promise<ScreenPrompt | null>;
    forget(paneId: string): void;
    startup(root: string, paneId: string): Promise<boolean>;
  };
  /**
   * The step's preview image (preview.ts `ensurePreview`): the agent's own at `out` when it drew one since `since`,
   * else a summary card of the doc rendered off-screen. Its idea-relative path, or null. Absent in tests that don't
   * need it: then a step finishes with whatever image its agent drew, if any.
   */
  preview?(root: string, doc: string, opts: { ideaName: string; label: string; since?: number | null; out?: string }): Promise<string | null>;
}

// ---- Reading what agents produced ----------------------------------------------------------

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const statOf = (p: string): fs.Stats | null => {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? st : null;
  } catch {
    return null;
  }
};

/** A real PNG file (its 8-byte signature), not a symlink, written at or after `since` when given. */
export function isPng(file: string, since: number | null = null): boolean {
  const st = statOf(file);
  if (!st || st.size <= PNG_MAGIC.length || (since !== null && st.mtimeMs < since - SLACK_MS)) return false;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(PNG_MAGIC.length);
      fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.equals(PNG_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Where an item's output lives in this idea (the path its IDEA.md line names, else the default). */
export function itemPath(root: string, id: string, item: IdeaItemId): string {
  return parseIdeaMd(fs.readFileSync(path.join(root, 'IDEA.md'), 'utf8'), id).items[item].path;
}

/** A Markdown output that is there and non-trivial (written at or after `since` when given); its text, else null. */
export function docOutput(root: string, rel: string, since: number | null = null): string | null {
  const full = path.join(root, rel);
  const st = statOf(full);
  if (!st || st.size <= MIN_DOC_BYTES || (since !== null && st.mtimeMs < since - SLACK_MS)) return null;
  try {
    if (!fs.realpathSync(full).startsWith(fs.realpathSync(root) + path.sep)) return null;
    return fs.readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

const brandDir = (n: number) => `design/brand/option-${n}`;

/** One option's `brand.json`, checked: a name, a tagline, a `#RRGGBB` palette, and (when given) its typography. */
export function readBrandJson(file: string): { name: string; tagline: string; palette: { name: string; hex: string }[]; recommended: boolean } | null {
  try {
    if (!statOf(file)) return null;
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const name = typeof j.name === 'string' ? j.name.trim().slice(0, 80) : '';
    if (!name) return null;
    const tagline = typeof j.tagline === 'string' ? j.tagline.trim().slice(0, 200) : '';
    const palette = (Array.isArray(j.palette) ? j.palette : [])
      .map((p) => p as { name?: unknown; hex?: unknown })
      .filter((p) => typeof p?.hex === 'string' && /^#[0-9a-f]{6}$/i.test(p.hex))
      .slice(0, 8)
      .map((p) => ({ name: typeof p.name === 'string' ? p.name.trim().slice(0, 40) : (p.hex as string), hex: (p.hex as string).toUpperCase() }));
    return { name, tagline, palette, recommended: j.recommended === true };
  } catch {
    return null;
  }
}

/** How many logo options are complete (valid brand.json and a real logo.png, written since `since`). */
export function brandDone(root: string, since: number | null): number {
  let n = 0;
  for (let i = 1; i <= LOGO_OPTIONS; i++) if (readBrandJson(path.join(root, brandDir(i), 'brand.json')) && isPng(path.join(root, brandDir(i), 'logo.png'), since)) n++;
  return n;
}

/** Every `#RRGGBB` colour anywhere in a JSON value. */
function hexesIn(v: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || out.length > 64) return out;
  if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim())) out.push(v.trim().toUpperCase());
  else if (Array.isArray(v)) for (const x of v) hexesIn(x, out, depth + 1);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) hexesIn(x, out, depth + 1);
  return out;
}

/** The design system's `tokens.json`, checked: a JSON object with at least one `#RRGGBB` colour; its name and colours. */
export function readTokens(file: string): { name: string; colors: string[] } | null {
  try {
    if (!statOf(file)) return null;
    const j = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const o = j as Record<string, unknown>;
    const colors = hexesIn(o.color ?? o.colors ?? o);
    if (!colors.length) return null;
    return { name: typeof o.name === 'string' ? o.name.trim().slice(0, 80) : '', colors };
  } catch {
    return null;
  }
}

/** The brand step's first half is written (since `since`): DESIGN.md non-trivial, tokens.json valid, tokens.css there. */
export function designSystemDone(root: string, since: number | null): boolean {
  const [md, json, css] = DESIGN_SYSTEM_FILES;
  const cssSt = statOf(path.join(root, css));
  return !!docOutput(root, md, since) && !!readTokens(path.join(root, json)) && !!cssSt && cssSt.size > 0 && (since === null || cssSt.mtimeMs >= since - SLACK_MS);
}

/** The landing page is built (since `since`): its LANDING.md and a real desktop screenshot under `dir`. */
export function landingDone(root: string, dir: string, since: number | null): boolean {
  const f = landingFiles(dir);
  return !!docOutput(root, f.readme, since) && isPng(path.join(root, f.desktop), since);
}

/** The bytes of the files in a folder (one level, as the landing shots are), 0 when it is missing. */
export function folderBytes(dir: string): number {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => n + (e.isFile() ? (statOf(path.join(dir, e.name))?.size ?? 0) : 0), 0);
  } catch {
    return 0;
  }
}

/** `landing/shots/index.html`: the landing page's screenshots, desktop and phone side by side, self-contained. */
export function landingHtml(ideaName: string, shots: readonly { file: string; label: string }[]): string {
  const figs = shots.map((s) => `<figure><img src="${escapeHtml(s.file)}" alt="${escapeHtml(ideaName)} landing page, ${escapeHtml(s.label)}" loading="lazy"><figcaption>${escapeHtml(s.label)}</figcaption></figure>`).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(ideaName)} — landing page</title>
<style>
:root{color-scheme:light dark;font-family:-apple-system,system-ui,sans-serif}
body{margin:0;padding:24px;background:Canvas;color:CanvasText}
h1{font-size:20px;margin:0 0 16px}
.row{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,1fr);gap:16px;align-items:start}
figure{margin:0;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:10px;overflow:hidden}
img{display:block;width:100%;height:auto}
figcaption{padding:8px 10px;font-size:13px}
</style></head><body>
<h1>${escapeHtml(ideaName)} — landing page</h1>
<div class="row">
${figs}
</div>
</body></html>
`;
}

/** The 3 brand options, when every one is complete; else null. */
export function readBrandOptions(root: string, id: string, since: number | null = null): IdeaBrandOption[] | null {
  const out: IdeaBrandOption[] = [];
  for (let n = 1; n <= LOGO_OPTIONS; n++) {
    const j = readBrandJson(path.join(root, brandDir(n), 'brand.json'));
    if (!j || !isPng(path.join(root, brandDir(n), 'logo.png'), since)) return null;
    out.push({ n, name: j.name, tagline: j.tagline, palette: j.palette, logoUrl: ideaFileUrl(id, `${brandDir(n)}/logo.png`) });
  }
  return out;
}

/** The option the brand agent recommends (`"recommended": true` in its brand.json; the first such), else 1. */
export function recommendedBrand(root: string): number {
  for (let n = 1; n <= LOGO_OPTIONS; n++) if (readBrandJson(path.join(root, brandDir(n), 'brand.json'))?.recommended) return n;
  return 1;
}

/** The mockups drawn so far (real PNGs written since `since`), and the first screen still missing. */
export function mockupProgress(root: string, screens: readonly ScreenEntry[], since: number | null): IdeaProgress {
  const missing = screens.filter((s) => !isPng(path.join(root, s.file), since));
  return { done: screens.length - missing.length, total: screens.length, current: missing[0] ? `${missing[0].code} — ${missing[0].name}` : null };
}

/**
 * `design/screens/index.html`: every mockup with its screen's name, self-contained (relative images, inline CSS). Each
 * image keeps its own aspect ratio; `format` sizes the columns (narrower for phone-portrait mockups).
 */
export function galleryHtml(ideaName: string, screens: readonly ScreenEntry[], format: MockupFormat = 'portrait'): string {
  const [w, h] = MOCKUP_SIZE[format].split('x');
  const cards = screens
    .map((s) => `<figure><img src="${escapeHtml(path.basename(s.file))}" alt="${escapeHtml(s.code)} — ${escapeHtml(s.name)}" loading="lazy"><figcaption><b>${escapeHtml(s.code)}</b> ${escapeHtml(s.name)}</figcaption></figure>`)
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(ideaName)} — screens</title>
<style>
:root{color-scheme:light dark;font-family:-apple-system,system-ui,sans-serif}
body{margin:0;padding:24px;background:Canvas;color:CanvasText}
h1{font-size:20px;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(${format === 'portrait' ? 200 : 320}px,1fr));gap:16px;align-items:start}
figure{margin:0;border:1px solid color-mix(in srgb,CanvasText 15%,transparent);border-radius:10px;overflow:hidden}
img{display:block;width:100%;height:auto;aspect-ratio:auto ${w}/${h}}
figcaption{padding:8px 10px;font-size:13px}
</style></head><body>
<h1>${escapeHtml(ideaName)} — ${screens.length} screen${screens.length === 1 ? '' : 's'}</h1>
<div class="grid">
${cards}
</div>
</body></html>
`;
}

// ---- The pipeline --------------------------------------------------------------------------

const label = (item: IdeaItemId) => IDEA_ITEMS.find((s) => s.id === item)!.label;
/** The item's label on this idea (an older idea's brand step is "Logo & branding"). */
const labelOn = (idea: Idea, item: IdeaItemId) => idea.items.find((i) => i.id === item)?.label ?? label(item);
/** Written by the planning agent, as one document run (the landing page too); the brand is the one that is not. */
const isDoc = (item: IdeaItemId) => item !== 'brand';
const promptIdea = (idea: Idea): PromptIdea => ({ id: idea.id, name: idea.name, pitch: idea.pitch });
const ready = (st: AgentStatus | 'gone' | null) => st === 'idle' || st === 'done';
/** Whether this idea has the item (an older idea has no Research or Landing page). */
const hasItem = (idea: Pick<Idea, 'items'>, item: IdeaItemId) => idea.items.some((i) => i.id === item);
/** The brand is derived from the landing page (a design system, then logos), not three directions from the PRD. */
const systemBrand = (idea: Pick<Idea, 'items'>) => hasItem(idea, 'landing');
type BrandPhase = NonNullable<StoredItem['phase']>;
/** Which half of the brand step a run is in: an older idea's has only the logos. */
const brandPhase = (idea: Idea, s: StoredItem | null | undefined): BrandPhase => (systemBrand(idea) ? (s?.phase ?? 'system') : 'logos');
/** Whether a run of `item` is on the planning agent (a document, or the brand's design-system half). */
const onPlanner = (idea: Idea, item: IdeaItemId, s: StoredItem) => isDoc(item) || brandPhase(idea, s) === 'system';
const PREVIOUS: Partial<Record<IdeaItemId, IdeaItemId>> = { prd: 'research', flows: 'prd', screens: 'flows', landing: 'screens' };
/** The item a document item is written from (the PRD from the research, flows from the PRD…), when the idea has it. */
const previousDoc = (idea: Idea, item: IdeaItemId): IdeaItemId | null => {
  const p = PREVIOUS[item];
  return p && hasItem(idea, p) ? p : null;
};

/**
 * What `item` waits on in this idea: `ITEM_DEPS`, with a dependency the idea doesn't have replaced by what that one
 * waits on (an older idea's PRD waits on nothing); an older idea's brand step on `LEGACY_DEPS`.
 */
export function depsOf(idea: Pick<Idea, 'items'>, item: IdeaItemId): IdeaItemId[] {
  const direct = item === 'brand' && !systemBrand(idea) ? LEGACY_DEPS.brand! : ITEM_DEPS[item];
  return [...new Set(direct.flatMap((d) => (hasItem(idea, d) ? [d] : depsOf(idea, d))))];
}
/** Whether every item `item` depends on is done. */
const depsDone = (idea: Idea, item: IdeaItemId) => depsOf(idea, item).every((d) => idea.items.find((i) => i.id === d)?.status === 'done');
/** The first unfinished dependency of `item`, for a 409. */
const blockerOf = (idea: Idea, item: IdeaItemId) => depsOf(idea, item).find((d) => idea.items.find((i) => i.id === d)?.status !== 'done') ?? null;

/** The planning agent's prompt for a document item: built on the item before it (the landing page on all of them). */
function docPrompt(idea: Idea, root: string, item: IdeaItemId): string {
  const file = itemPath(root, idea.id, item);
  const before = previousDoc(idea, item);
  const at = (i: IdeaItemId) => (hasItem(idea, i) ? itemPath(root, idea.id, i) : null);
  const inputs = item === 'landing' ? { research: at('research'), prd: at('prd'), flows: at('flows') } : {};
  return itemPrompt(item, promptIdea(idea), file, before ? itemPath(root, idea.id, before) : null, inputs);
}

/**
 * Whether the pipeline drives this idea on its own: a folder idea, not graduated or archived, whose checklist was
 * started (an item is done or has run state). An idea nobody started is left for you to start.
 */
function inFlight(idea: Idea, stored: StoredIdea | null): boolean {
  if (idea.graduatedTo || idea.archived || idea.stage === 'note' || !idea.root) return false;
  if (idea.items.some((i) => i.status === 'done')) return true;
  return Object.values(stored?.items ?? {}).some((s) => !!(s?.status || s?.gate || s?.startedAt || s?.reviewAt));
}

export class IdeaPipeline {
  private deps: PipelineDeps;
  private locks = new Map<string, Promise<unknown>>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private lastCards = '';
  private current: AttentionItem[] = [];

  constructor(deps: PipelineDeps) {
    this.deps = deps;
  }

  /** One thing at a time per idea: a tick and an answer never interleave. */
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const p = prev.then(fn, fn);
    const tail = p.catch(() => {});
    this.locks.set(id, tail);
    void tail.then(() => {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    });
    return p;
  }

  private patch(id: string, item: IdeaItemId, s: StoredItem, extra: Partial<Omit<StoredIdea, 'id' | 'updatedAt' | 'items'>> = {}) {
    updateStoredIdea(id, { ...extra, items: { [item]: s } }, this.deps.now());
  }

  private idea(id: string): { idea: Idea; root: string } {
    const idea = this.deps.home.get(id);
    const root = idea ? this.deps.home.root(id) : null;
    if (!idea || !root) throw new IdeaError(404, 'No such idea');
    return { idea, root };
  }

  // ---- Watching ----

  /** Look at every idea once: finish runs whose output is there, start what is next, follow mockups, then publish the cards. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      let ideas: Idea[] = [];
      try {
        ideas = this.deps.home.list();
      } catch (err) {
        console.error('[ideas] pipeline: listing failed:', (err as Error).message);
      }
      for (const idea of ideas) {
        await this.locked(idea.id, () => this.tickIdea(idea.id)).catch((err) => console.error(`[ideas] pipeline ${idea.id}:`, (err as Error).message));
      }
      await this.tickStuck(ideas).catch((err) => console.error('[ideas] pipeline: reading stuck agents failed:', (err as Error).message));
      this.publishCards();
    } finally {
      this.ticking = false;
    }
  }

  /**
   * An agent of the idea reported: look at the idea now, as a tick would (finish runs whose output is there, start what is
   * next), instead of waiting for the next one. Returns the label of the stage that is running (or stuck) for it, else null.
   */
  async recheckIdea(id: string): Promise<string | null> {
    await this.locked(id, () => this.tickIdea(id));
    this.publishCards();
    const idea = this.deps.home.get(id);
    const stored = getStoredIdea(id);
    const open = idea?.items.find((it) => it.status !== 'done' && (stored?.items?.[it.id]?.status === 'working' || stored?.items?.[it.id]?.status === 'failed'));
    return open ? labelOn(idea!, open.id) : null;
  }

  private async tickIdea(id: string): Promise<void> {
    const idea = this.deps.home.get(id);
    const root = this.deps.home.root(id);
    if (!idea || !root || idea.graduatedTo) return;
    let changed = false;
    const stored = getStoredIdea(id);
    // IDEA.md wins: an item checked by hand drops its run state (but keeps its artifact and mockups).
    for (const it of idea.items) {
      const s = stored?.items?.[it.id];
      if (it.status === 'done' && (s?.status || s?.gate)) {
        this.patch(id, it.id, { status: null, gate: null, phase: null, detail: it.id === 'screens' || it.id === 'landing' ? (s.detail ?? null) : null, startedAt: null });
        changed = true;
      }
    }
    if (await this.tickMockups(idea, root)) changed = true;

    for (const it of idea.items) {
      if (it.status === 'done') continue;
      const s = getStoredIdea(id)?.items?.[it.id] ?? {};
      if (s.status === 'working') changed = (await this.tickWorking(this.idea(id).idea, root, it.id, s)) || changed;
      else if (s.status === 'failed' && it.id === 'brand' && brandPhase(idea, s) === 'logos') {
        // Failed or stuck: whatever was written since (or is already there in another layout) still completes it.
        if (await this.recoverBrand(this.idea(id).idea, root, s, s.startedAt ?? null)) changed = true;
      } else if (s.status === 'review') {
        // Left waiting on an approval by an earlier version: it continues on its own now.
        await this.complete(this.idea(id).idea, root, it.id, s);
        changed = true;
      } else if (!s.status && isDoc(it.id) && depsDone(idea, it.id) && idea.agentPaneId && ready(this.deps.status(idea.agentPaneId))) {
        // Written by the planning agent on its own: done once it is idle.
        const file = itemPath(root, id, it.id);
        if (this.produced(idea, root, it.id, file, null)) {
          await this.complete(this.idea(id).idea, root, it.id, { ...s, paneId: idea.agentPaneId });
          changed = true;
        }
      }
    }
    if (await this.autoStart(id)) changed = true;
    if (changed) this.deps.home.check(true);
  }

  /**
   * Start every item whose dependencies are done and that has not run yet, for an idea in flight (`inFlight`). A start
   * that throws (herdr down, Codex missing) fails the item with a Retry card instead of trying again every tick.
   */
  private async autoStart(id: string): Promise<boolean> {
    let changed = false;
    for (;;) {
      const { idea, root } = this.idea(id);
      const stored = getStoredIdea(id);
      if (!inFlight(idea, stored)) return changed;
      const next = idea.items.find((it) => it.status === 'todo' && !stored?.items?.[it.id]?.status && depsDone(idea, it.id));
      if (!next) return changed;
      try {
        if (isDoc(next.id)) await this.runDoc(idea, root, next.id);
        else await this.runBrand(idea, root);
      } catch (err) {
        this.patch(id, next.id, { status: 'failed', gate: null, detail: `Its agent could not start: ${(err as Error).message}. Retry to run it again.` });
      }
      changed = true;
    }
  }

  /** The prompt each idea's agent is stuck on (its planning agent first, then a Codex job), and the panes they are on. */
  private stuckByIdea = new Map<string, ScreenPrompt>();
  private stuckPanes = new Set<string>();

  /** The prompt one of the idea's agents is stuck on, if any (the idea shows "Needs you"; its `stuck:` card). */
  stuckOf(id: string): ScreenPrompt | null {
    return this.stuckByIdea.get(id) ?? null;
  }

  /**
   * Read every `blocked` idea agent's screen, and an `idle` working Codex job's. Its own folder-trust or hook-review
   * screen is answered (an idea folder Shephrd made, on a pane it started: agent.ts); any other prompt becomes the idea's
   * `stuck:` card and "Needs you" (on an idle pane, only a menu or y/n question: `observe`'s `menuOnly`).
   */
  private async tickStuck(ideas: Idea[]) {
    const stuck = this.deps.stuck;
    if (!stuck) return;
    const next = new Map<string, ScreenPrompt>();
    const panes = new Set<string>();
    for (const idea of ideas) {
      if (idea.graduatedTo || idea.stage === 'note' || !idea.root) continue;
      // Its planning agent, each working item's agent, and the Screens mockups' Codex tab (which runs after Screens is
      // done, so its item is not `working`: it was never read, and a stuck mockups tab sat silent).
      const mockups = getStoredIdea(idea.id)?.items?.screens?.mockups;
      const jobs = new Map<string, string>();
      for (const i of idea.items) if (i.status === 'working' && i.paneId && i.paneId !== idea.agentPaneId) jobs.set(i.paneId, `${i.label} agent`);
      if (mockups?.paneId && !mockups.finished && mockups.paneId !== idea.agentPaneId) jobs.set(mockups.paneId, 'Mockups agent');
      const candidates = [...new Set([idea.agentPaneId, ...jobs.keys()].filter((p): p is string => !!p))];
      for (const pane of candidates) {
        const status = this.deps.status(pane);
        // herdr reports a fresh Codex `idle` while its hook review is up, so a Codex job's pane is read when it is idle
        // too: a menu there is a prompt it is stuck on, never the job at rest.
        const idleJob = jobs.has(pane) && (status === 'idle' || status === 'done' || status === 'unknown');
        if (status !== 'blocked' && !idleJob) continue;
        if (await stuck.startup(idea.root, pane).catch(() => false)) continue;
        const who = jobs.get(pane) ?? 'Planning agent';
        const sp = await stuck.observe(pane, `${who} · ${idea.name}`, { menuOnly: status !== 'blocked' }).catch(() => null);
        if (!sp) continue;
        panes.add(pane);
        if (!next.has(idea.id)) next.set(idea.id, sp);
      }
    }
    for (const p of this.stuckPanes) if (!panes.has(p)) stuck.forget(p);
    const key = (m: Map<string, ScreenPrompt>) => [...m].map(([id, p]) => `${id}:${p.id}`).join(',');
    const changed = key(next) !== key(this.stuckByIdea);
    this.stuckByIdea = next;
    this.stuckPanes = panes;
    if (changed) this.deps.home.check(true);
  }

  /** Whether an item's output is there (and, for a run, written after it was asked for); the brand's for its `phase`. */
  private produced(idea: Idea, root: string, item: IdeaItemId, file: string, since: number | null, phase: BrandPhase = 'logos'): boolean {
    if (item === 'brand') return phase === 'system' ? designSystemDone(root, since) : brandDone(root, since) === LOGO_OPTIONS;
    if (item === 'landing') return landingDone(root, file, since);
    const text = docOutput(root, file, since);
    return !!text && (item !== 'screens' || parseScreens(text).length > 0);
  }

  private async tickWorking(idea: Idea, root: string, item: IdeaItemId, s: StoredItem): Promise<boolean> {
    const pane = s.paneId ?? null;
    const phase = brandPhase(idea, s);
    let st = pane ? this.deps.status(pane) : 'gone';
    if (st === null) return false;
    if (st === 'gone') {
      // The planning agent was restarted: follow it to its new pane rather than fail.
      if (onPlanner(idea, item, s) && idea.agentPaneId && idea.agentPaneId !== pane) {
        this.patch(idea.id, item, { paneId: idea.agentPaneId });
        return true;
      }
      // A Codex tab that finished and was closed by hand still counts when everything is there.
      if (!(item === 'brand' && phase === 'logos' && (this.produced(idea, root, item, '', s.startedAt ?? null) || this.normalised(root, s.startedAt ?? null)))) {
        this.patch(idea.id, item, { status: 'failed', detail: 'Its agent stopped before it finished. Retry to run it again.' });
        return true;
      }
      st = 'done';
    }
    let changed = false;
    if (item === 'brand' && phase === 'logos') {
      const done = brandDone(root, s.startedAt ?? null);
      if (done !== (s.progress?.done ?? -1)) {
        this.patch(idea.id, item, { progress: { done, total: LOGO_OPTIONS, current: done < LOGO_OPTIONS ? `Option ${done + 1}` : null } });
        changed = true;
      }
    }
    const logos = item === 'brand' && phase === 'logos';
    if (!ready(st)) return (logos && (await this.stalled(idea, root, s))) || changed;
    if (logos && !this.produced(idea, root, item, '', s.startedAt ?? null) && !this.normalised(root, s.startedAt ?? null) && (await this.stalled(idea, root, s))) return true;
    const file = isDoc(item) ? itemPath(root, idea.id, item) : '';
    if (!this.produced(idea, root, item, file, s.startedAt ?? null, phase)) return this.nudge(idea, item, file, s) || changed;
    if (item === 'brand' && phase === 'system') await this.systemWritten(idea, root, s);
    else await this.complete(idea, root, item, s);
    return true;
  }

  /**
   * The brand's first half is written: publish DESIGN.md as the item's artifact, commit the design system, and start
   * the logos on Codex in that brand. A Codex that can't start fails the item in its logos half (Retry draws them).
   */
  private async systemWritten(idea: Idea, root: string, s: StoredItem) {
    const artifactId = this.deps.publish(root, { path: DESIGN_SYSTEM_FILES[0], title: `${idea.name} — design system`, kind: 'report', summary: `The brand and design system of "${idea.name}", extracted from its landing page`, ...(s.artifactId ? { id: s.artifactId } : {}) });
    this.patch(idea.id, 'brand', { artifactId: artifactId ?? s.artifactId ?? null });
    // Its preview (visual proof, preview.ts): the agent's brand sheet, else a card of DESIGN.md.
    const preview = await this.previewOf(idea, root, DESIGN_SYSTEM_FILES[0], 'Design system', s.startedAt ?? null, DESIGN_PREVIEW);
    await this.deps.commit(root, [...DESIGN_SYSTEM_FILES, ...(preview ? [preview] : [])], 'idea: Design system').catch((err) => console.error(`[ideas] ${idea.id}: commit failed:`, (err as Error).message));
    try {
      await this.runBrand(this.idea(idea.id).idea, root, { phase: 'logos' });
    } catch (err) {
      this.patch(idea.id, 'brand', { status: 'failed', phase: 'logos', paneId: null, progress: null, detail: `The design system is written, but the logos could not start: ${(err as Error).message}. Retry to draw them.` });
    }
  }

  /** Normalise what is under `design/brand/` into `option-N/` (never overwrites; failures are logged); whether the options are all there. */
  private normalised(root: string, since: number | null): boolean {
    try {
      normalizeBrand(root);
    } catch (err) {
      console.error(`[ideas] ${root}: normalising the brand failed:`, (err as Error).message);
    }
    return brandDone(root, since) === LOGO_OPTIONS;
  }

  /**
   * Normalise, and when the options are all there complete the brand item (from a failed or stuck run too). `since`:
   * the run's start for the pipeline's own checks, null for an explicit `recheck` (accept the files that are there).
   */
  private async recoverBrand(idea: Idea, root: string, s: StoredItem, since: number | null): Promise<boolean> {
    if (!this.normalised(root, since)) return false;
    await this.complete(this.idea(idea.id).idea, root, 'brand', s);
    return true;
  }

  /**
   * The brand's logos made no progress for `BRAND_IDLE_MS` (nothing under design/brand/ changed since): normalise once
   * more, and when the options still are not there mark the item stuck: failed, with what was expected and found.
   * True when it did either.
   */
  private async stalled(idea: Idea, root: string, s: StoredItem): Promise<boolean> {
    const last = Math.max(s.startedAt ?? 0, brandNewest(root));
    if (!last || this.deps.now() - last < (this.deps.brandIdleMs ?? BRAND_IDLE_MS)) return false;
    if (await this.recoverBrand(idea, root, s, s.startedAt ?? null)) return true;
    const found = brandFound(root);
    this.patch(idea.id, 'brand', { status: 'failed', progress: null, stuck: { expected: BRAND_EXPECTED, found }, detail: `Stuck: expected ${BRAND_EXPECTED}; found ${found.length ? found.join(', ') : 'nothing'}. Re-check to use the files that are there, or Retry to draw again.` });
    return true;
  }

  /**
   * Its agent went idle without its output (it stopped to ask, most likely): tell it once to decide for itself and
   * write it. Nothing reaches you for this; a run whose agent stops for good fails with a Retry card instead.
   */
  private nudge(idea: Idea, item: IdeaItemId, file: string, s: StoredItem): boolean {
    if (!s.paneId || s.nudgedAt || !s.startedAt || this.deps.now() - s.startedAt < NUDGE_AFTER_MS) return false;
    const out =
      item === 'landing'
        ? `\`${landingFiles(file).readme}\` and the screenshots in \`${landingFiles(file).shots}/\``
        : isDoc(item)
          ? `\`${file}\``
          : brandPhase(idea, s) === 'system'
            ? DESIGN_SYSTEM_FILES.map((f) => `\`${f}\``).join(', ')
            : `the ${LOGO_OPTIONS} options under \`design/brand/\``;
    void this.deps.prompt(s.paneId, nudgePrompt(promptIdea(idea), labelOn(idea, item), out)).catch(() => {});
    this.patch(idea.id, item, { nudgedAt: this.deps.now() });
    return true;
  }

  /** The output is there and its agent is idle: publish it and check it off (the brand: apply the recommended option). */
  private async complete(idea: Idea, root: string, item: IdeaItemId, s: StoredItem) {
    if (item === 'brand') {
      const options = readBrandOptions(root, idea.id, s.startedAt ?? null) ?? readBrandOptions(root, idea.id) ?? [];
      const n = recommendedBrand(root);
      const option = options.find((o) => o.n === n) ?? options[0];
      if (!option) {
        this.patch(idea.id, item, { status: 'failed', detail: 'The logo options were incomplete. Retry to draw them again.' });
        return;
      }
      updateStoredIdea(idea.id, { brandOptions: options }, this.deps.now());
      await this.pickBrand(idea, root, option.n, s.paneId ?? null, 'recommended');
      return;
    }
    if (item === 'landing') return this.completeLanding(idea, root, s);
    const file = itemPath(root, idea.id, item);
    const artifactId = this.deps.publish(root, { path: file, title: `${idea.name} — ${labelOn(idea, item)}`, kind: item === 'prd' ? 'plan' : 'report', summary: `${labelOn(idea, item)} for the idea "${idea.name}" (${file})`, ...(s.artifactId ? { id: s.artifactId } : {}) });
    const extra: Partial<StoredIdea> = {};
    if (item === 'screens') {
      // What the optional mockups would take, shown on the idea.
      const screens = parseScreens(docOutput(root, file) ?? '');
      extra.estimate = estimate({ logos: 0, screens: screens.length }, this.deps.billing());
    }
    this.patch(idea.id, item, { artifactId: artifactId ?? s.artifactId ?? null, paneId: s.paneId ?? null, progress: null, nudgedAt: null }, extra);
    // Every step ends with an image (visual proof, preview.ts): the agent's diagram, else a summary card of the doc.
    const preview = await this.previewOf(idea, root, file, labelOn(idea, item), s.startedAt ?? null);
    await this.markDone(idea, root, item, preview ? [preview] : []);
  }

  /** The step's preview (`deps.preview`), or null; a failure is logged and never holds the step up. */
  private async previewOf(idea: Idea, root: string, doc: string, label: string, since: number | null, out?: string): Promise<string | null> {
    if (!this.deps.preview) return null;
    try {
      return await this.deps.preview(root, doc, { ideaName: idea.name, label, since, ...(out ? { out } : {}) });
    } catch (err) {
      console.error(`[ideas] ${idea.id}: preview of ${doc} failed:`, (err as Error).message);
      return null;
    }
  }

  /**
   * The landing page is built: a `.gitignore` when it has none, `landing/shots/index.html`, the shots published (only
   * under the artifact size limit: else the item says so and they stay viewable from the idea), checked, committed.
   */
  private async completeLanding(idea: Idea, root: string, s: StoredItem) {
    const dir = itemPath(root, idea.id, 'landing').replace(/\/+$/, '');
    const f = landingFiles(dir);
    const ignore = path.join(root, dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, LANDING_GITIGNORE);
    const shots = [
      { file: f.desktop, label: 'Desktop' },
      { file: f.mobile, label: 'Phone' },
    ].filter((x) => isPng(path.join(root, x.file)));
    fs.writeFileSync(path.join(root, f.shots, 'index.html'), landingHtml(idea.name, shots.map((x) => ({ file: path.basename(x.file), label: x.label }))));
    const bytes = folderBytes(path.join(root, f.shots));
    let artifactId = s.artifactId ?? null;
    let detail: string | null = null;
    if (bytes > landingPublishMax()) {
      detail = `Screenshots not published: ${(bytes / 1048576).toFixed(1)} MB is over the ${Math.round(landingPublishMax() / 1048576)} MB limit. Open them here.`;
    } else {
      const published = this.deps.publish(root, { path: f.shots, title: `${idea.name} — landing page`, kind: 'mockup', summary: `The landing page of "${idea.name}" (${dir}/), built with /awwwards`, ...(artifactId ? { id: artifactId } : {}) });
      if (published) artifactId = published;
      else detail = 'Screenshots not published (the publish failed). Open them here.';
    }
    this.patch(idea.id, 'landing', { artifactId, paneId: s.paneId ?? null, progress: null, nudgedAt: null });
    await this.markDone(idea, root, 'landing', [dir]);
    if (detail) this.patch(idea.id, 'landing', { detail });
  }

  /** Apply brand option `n`: CHOSEN.md (naming the others), `brandChoice`, the item checked, its Codex tab closed. */
  private async pickBrand(idea: Idea, root: string, n: number, pane: string | null, how: 'recommended' | 'picked') {
    const options = getStoredIdea(idea.id)?.brandOptions ?? readBrandOptions(root, idea.id) ?? [];
    const option = options.find((o) => o.n === n);
    if (!option) throw new IdeaError(409, `${label('brand')}: there is no option ${n}`);
    fs.mkdirSync(path.join(root, 'design', 'brand'), { recursive: true });
    fs.writeFileSync(path.join(root, 'design', 'brand', 'CHOSEN.md'), chosenMd(option, { how, alternatives: options.filter((o) => o.n !== n) }));
    updateStoredIdea(idea.id, { brandChoice: n }, this.deps.now());
    await this.markDone(this.idea(idea.id).idea, root, 'brand', ['design/brand/CHOSEN.md'], how === 'picked' ? `idea: ${labelOn(idea, 'brand')} switched to option ${n}` : undefined);
    if (pane && this.deps.status(pane) !== 'gone') await this.deps.close(pane).catch(() => {});
    // The pane stays on the item so its row can still open the transcript; only a `working` item's pane is acted on.
    this.patch(idea.id, 'brand', { progress: null, nudgedAt: null });
  }

  /** Follow a mockups run: progress by counting real PNGs, then the gallery. True when something changed. */
  private async tickMockups(idea: Idea, root: string): Promise<boolean> {
    const s = getStoredIdea(idea.id)?.items?.screens;
    const m = s?.mockups;
    if (!m || m.finished) return false;
    const screens = parseScreens(docOutput(root, itemPath(root, idea.id, 'screens')) ?? '');
    const progress = mockupProgress(root, screens, m.startedAt);
    const st = m.paneId ? this.deps.status(m.paneId) : 'gone';
    if (st === null) return false;
    const all = progress.done === progress.total && progress.total > 0;
    if (all && (ready(st) || st === 'gone')) {
      fs.mkdirSync(path.join(root, 'design', 'screens'), { recursive: true });
      fs.writeFileSync(path.join(root, 'design', 'screens', 'index.html'), galleryHtml(idea.name, screens, this.mockupFormatOf(root, idea.id)));
      const artifactId = this.deps.publish(root, { path: 'design/screens', title: `${idea.name} — screen mockups`, kind: 'mockup', summary: `${screens.length} screen mockups for "${idea.name}"`, ...(m.artifactId ? { id: m.artifactId } : {}) });
      this.patch(idea.id, 'screens', { mockups: { ...m, finished: true, artifactId }, progress, detail: `${screens.length} mockups drawn`, ...(artifactId ? { artifactId } : {}) });
      await this.deps.commit(root, ['design/screens'], 'idea: Screens mockups').catch((err) => console.error(`[ideas] ${idea.id}: commit failed:`, (err as Error).message));
      if (m.paneId && st !== 'gone') await this.deps.close(m.paneId).catch(() => {});
      return true;
    }
    if (st === 'gone') {
      this.patch(idea.id, 'screens', { mockups: { ...m, finished: true }, progress, detail: `Mockups stopped at ${progress.done} of ${progress.total}` });
      return true;
    }
    if (progress.done !== s.progress?.done || progress.current !== s.progress?.current) {
      this.patch(idea.id, 'screens', { progress, detail: `Drawing mockups: ${progress.done} of ${progress.total}` });
      return true;
    }
    return false;
  }

  // ---- Starting and answering ----

  /** Run a document item on the planning agent (a start, a retry, a re-run). */
  private async runDoc(idea: Idea, root: string, item: IdeaItemId, prompt?: string): Promise<string | null> {
    const file = itemPath(root, idea.id, item);
    if (item === 'landing' && this.deps.skillPresent && !this.deps.skillPresent('awwwards')) {
      // The landing page is built with /awwwards, never improvised: say so and stop, Retry runs it once the skill is back.
      this.patch(idea.id, item, { status: 'failed', gate: null, paneId: null, progress: null, detail: LANDING_SKILL_ERROR });
      return null;
    }
    const pane = await this.deps.planner(idea.id);
    const startedAt = this.deps.now();
    await this.deps.prompt(pane, prompt ?? docPrompt(idea, root, item));
    this.patch(idea.id, item, { status: 'working', gate: null, paneId: pane, startedAt, detail: workingDetail(item, file), progress: null, reviewAt: null, nudgedAt: null });
    return pane;
  }

  /**
   * Start (or redo) the brand step. An idea with a landing page starts with its `system` half on the planning agent
   * (or `phase: 'logos'`, once the design system is there: a re-roll, a retry of the logos); the logos run on Codex:
   * its existing tab when it is still there, else a new one.
   */
  private async runBrand(idea: Idea, root: string, opts: { reroll?: boolean; note?: string | null; phase?: BrandPhase | null } = {}): Promise<string> {
    const system = systemBrand(idea);
    const phase: BrandPhase = !system ? 'logos' : opts.phase === 'logos' && designSystemDone(root, null) ? 'logos' : 'system';
    const stored = getStoredIdea(idea.id)?.items?.brand;
    if (phase === 'system') {
      const landing = itemPath(root, idea.id, 'landing');
      const pane = await this.deps.planner(idea.id);
      const startedAt = this.deps.now();
      await this.deps.prompt(pane, designSystemPrompt(promptIdea(idea), landing, { note: opts.note ?? null }));
      this.patch(
        idea.id,
        'brand',
        { status: 'working', gate: null, phase, paneId: pane, startedAt, reviewAt: null, nudgedAt: null, stuck: null, progress: null, detail: `The planning agent is extracting the brand and design system from ${landing}` },
        { brandOptions: undefined, brandChoice: null },
      );
      return pane;
    }
    const est = estimate({ logos: LOGO_OPTIONS, screens: 0 }, this.deps.billing());
    const prd = idea.items.find((i) => i.id === 'prd')?.files.find((f) => f.endsWith('.md')) ?? null;
    const prompt = brandPrompt(promptIdea(idea), { prd, reroll: opts.reroll, note: opts.note ?? null, system: system ? DESIGN_SYSTEM_FILES[0] : null });
    const startedAt = this.deps.now();
    // The design-system half ran on the planning agent: never send it the Codex brief.
    let pane = stored?.phase === 'system' ? null : (stored?.paneId ?? null);
    const st = pane ? this.deps.status(pane) : 'gone';
    if (pane && st !== 'gone' && st !== null) await this.deps.prompt(pane, prompt);
    else pane = await this.deps.codex(idea.id, root, `${idea.name.slice(0, 32)} · brand`, prompt);
    this.patch(
      idea.id,
      'brand',
      { status: 'working', gate: null, phase: system ? 'logos' : null, paneId: pane, startedAt, reviewAt: null, nudgedAt: null, stuck: null, progress: { done: 0, total: LOGO_OPTIONS, current: 'Option 1' }, detail: `Codex is drawing ${LOGO_OPTIONS} logo options${system ? ' in the design system' : ''} (${estimateLine(est)})` },
      { estimate: est, brandOptions: undefined, brandChoice: null },
    );
    return pane;
  }

  /** Phone-portrait or desktop/web-landscape mockups for this idea, from its SCREENS.md and PRD (`mockupFormat`). */
  private mockupFormatOf(root: string, id: string): MockupFormat {
    return mockupFormat(docOutput(root, itemPath(root, id, 'screens')), docOutput(root, itemPath(root, id, 'prd')));
  }

  /** Start the screen mockups on a new Codex tab (once Screens is done). Returns its pane, or null when no screens. */
  private async runMockups(idea: Idea, root: string): Promise<string | null> {
    const file = itemPath(root, idea.id, 'screens');
    const screens = parseScreens(docOutput(root, file) ?? '');
    if (!screens.length) return null;
    // The design system when there is one (it has the type and spacing too), else the chosen logo direction.
    const brandChosen = ['design/brand/DESIGN.md', 'design/brand/CHOSEN.md'].find((f) => fs.existsSync(path.join(root, f))) ?? null;
    const est = estimate({ logos: 0, screens: screens.length }, this.deps.billing());
    const startedAt = this.deps.now();
    const pane = await this.deps.codex(idea.id, root, `${idea.name.slice(0, 32)} · mockups`, mockupsPrompt(promptIdea(idea), file, screens, brandChosen, this.mockupFormatOf(root, idea.id)));
    this.patch(idea.id, 'screens', {
      mockups: { paneId: pane, startedAt, total: screens.length, finished: false },
      progress: { done: 0, total: screens.length, current: `${screens[0]!.code} — ${screens[0]!.name}` },
      detail: `Codex is drawing ${screens.length} mockups (${estimateLine(est)})`,
    });
    return pane;
  }

  /** Check a finished item in IDEA.md and commit its files. */
  private async markDone(idea: Idea, root: string, item: IdeaItemId, extraFiles: string[] = [], message = `idea: ${labelOn(idea, item)} done`) {
    await this.setItemChecked(root, item, true);
    const files = [...new Set([...(idea.items.find((i) => i.id === item)?.files ?? []), ...extraFiles, 'IDEA.md'])];
    await this.deps.commit(root, files, message).catch((err) => console.error(`[ideas] ${idea.id}: commit failed:`, (err as Error).message));
    this.patch(idea.id, item, { status: null, gate: null, phase: null, startedAt: null, reviewAt: null, detail: null, stuck: null });
  }

  private async setItemChecked(root: string, item: IdeaItemId, checked: boolean) {
    const md = path.join(root, 'IDEA.md');
    if (fs.statSync(md).size > 256 * 1024) throw new IdeaError(413, 'IDEA.md is too large to edit safely');
    const text = fs.readFileSync(md, 'utf8');
    const next = setChecked(text, item, checked);
    if (next !== text) fs.writeFileSync(md, next);
  }

  /**
   * Your answer on an idea (`POST /ideas/:id/answer`): `start` (an item whose dependencies are done), `retry` (a failed
   * run), `rerun` (a done or failed item runs again; the brand draws new options), `redirect` (with a `note`, sent to
   * the agent; the item reruns), `mockups` (Screens done: draw one mockup per screen), `1`/`2`/`3` (switch the brand),
   * `reroll`, `recheck` (the brand's logos: normalise what is under design/brand/ and complete from it, 409 with what was expected and found when it cannot), and `approve` / `approve-mockups` for an item an earlier version left in review. Throws `IdeaError`
   * 400 / 404 / 409.
   */
  answer(id: string, itemRaw: unknown, choiceRaw: unknown, noteRaw?: unknown): Promise<IdeaAnswerResult> {
    const item = IDEA_ITEMS.find((s) => s.id === itemRaw)?.id;
    if (!item) return Promise.reject(new IdeaError(400, `item is one of ${IDEA_ITEMS.map((s) => s.id).join(', ')}`));
    const choice = IDEA_CHOICES.find((c) => c === String(choiceRaw ?? '').trim().toLowerCase());
    if (!choice) return Promise.reject(new IdeaError(400, `choice is one of ${IDEA_CHOICES.join(', ')}`));
    if (noteRaw !== undefined && noteRaw !== null && typeof noteRaw !== 'string') return Promise.reject(new IdeaError(400, 'note must be a string'));
    const note = typeof noteRaw === 'string' && noteRaw.trim() ? noteRaw.trim().slice(0, 4000) : null;
    return this.locked(id, async () => {
      const out = await this.answerLocked(id, item, choice, note);
      // Whatever the answer finished, what comes after it starts now, not on the next tick.
      await this.autoStart(id).catch((err) => console.error(`[ideas] ${id}: starting the next item failed:`, (err as Error).message));
      this.deps.home.check(true);
      this.publishCards();
      return { ...out, status: this.deps.home.get(id)?.items.find((i) => i.id === item)?.status ?? out.status };
    });
  }

  private async answerLocked(id: string, item: IdeaItemId, choice: IdeaChoice, note: string | null): Promise<IdeaAnswerResult> {
    const { idea, root } = this.idea(id);
    const it = idea.items.find((i) => i.id === item);
    // An older idea has no Research or Landing page step (its IDEA.md has no line for them).
    if (!it) throw new IdeaError(409, `${label(item)}: this idea has no such step`);
    const s = getStoredIdea(id)?.items?.[item] ?? {};
    const result = (sentTo: string | null): IdeaAnswerResult => ({ ok: true, item, status: this.deps.home.get(id)?.items.find((i) => i.id === item)?.status ?? it.status, sentTo });
    const conflict = (why: string) => new IdeaError(409, `${label(item)}: ${why}`);

    if (choice === 'start' || choice === 'retry') {
      if (it.status === 'done') throw conflict('already done');
      const blocker = blockerOf(idea, item);
      if (blocker) throw conflict(`${label(blocker)} comes first`);
      if (choice === 'retry' && it.status !== 'failed') throw conflict('only a failed run can be retried');
      if (choice === 'start' && it.status === 'working') throw conflict('already running');
      if (it.status === 'review') {
        await this.complete(idea, root, item, s);
        return result(null);
      }
      if (isDoc(item)) return result(await this.runDoc(idea, root, item));
      // A stuck or failed run whose files are there in another layout is completed from them, not redrawn.
      if (choice === 'retry' && item === 'brand' && it.status === 'failed' && brandPhase(idea, s) === 'logos' && (await this.recoverBrand(idea, root, s, s.startedAt ?? null))) return result(null);
      // A retry picks up the half that failed (the logos, when the design system is written).
      return result(await this.runBrand(idea, root, { phase: choice === 'retry' ? (s.phase ?? null) : null }));
    }

    if (choice === 'recheck') {
      if (item !== 'brand') throw conflict('recheck is for Logo & branding');
      if (it.status !== 'failed' && it.status !== 'working') throw conflict(it.status === 'done' ? 'already done' : 'it has not run yet; start it');
      if (brandPhase(idea, s) !== 'logos') throw conflict('the design system is not written yet');
      if (await this.recoverBrand(idea, root, s, null)) return result(null);
      const found = brandFound(root);
      throw conflict(`stuck: expected ${BRAND_EXPECTED}, found ${found.length ? found.join(', ') : 'nothing'}`);
    }

    if (choice === 'mockups') {
      if (item !== 'screens') throw conflict('mockups are for Screens');
      if (it.status !== 'done') throw conflict('Screens is not done yet');
      if (s.mockups && !s.mockups.finished) throw conflict('the mockups are already being drawn');
      return result(await this.runMockups(idea, root));
    }

    if (choice === 'rerun' || choice === 'redirect' || choice === 'reroll') {
      if (choice === 'reroll' && item !== 'brand') throw conflict('reroll is for Logo & branding');
      if (it.status === 'working') throw conflict('already running');
      if (it.status === 'todo') throw conflict('it has not run yet; start it');
      if (choice === 'redirect' && !note && item === 'brand') throw new IdeaError(400, 'note is required to redirect the logo options (or pick reroll)');
      // Re-running a done item unchecks it; it is checked again when the new output is there.
      if (it.status === 'done') await this.setItemChecked(root, item, false);
      // The brand: a re-roll draws new logos (in the same design system); a rerun or a note redoes the design system too.
      if (item === 'brand') return result(await this.runBrand(idea, root, { reroll: choice !== 'redirect' || !note, note, phase: choice === 'reroll' ? 'logos' : null }));
      const file = itemPath(root, id, item);
      return result(await this.runDoc(idea, root, item, note ? redirectPrompt(promptIdea(idea), label(item), file, note) : undefined));
    }

    if (choice === 'approve' || choice === 'approve-mockups') {
      if (it.status !== 'review') throw conflict('not waiting on your answer');
      if (choice === 'approve-mockups' && item !== 'screens') throw conflict('mockups are for Screens');
      await this.complete(idea, root, item, s);
      return result(choice === 'approve-mockups' ? await this.runMockups(this.idea(id).idea, root) : null);
    }

    // `1` / `2` / `3`: switch the brand to another option.
    if (item !== 'brand') throw conflict(`${choice} is for Logo & branding`);
    if (it.status !== 'done' && it.status !== 'review') throw conflict('the logo options are not ready yet');
    await this.pickBrand(idea, root, Number(choice), s.paneId ?? null, 'picked');
    return result(null);
  }

  /** `POST /ideas/:id/pipeline`: start the first item that can start (its dependencies done, not running). */
  async startNext(id: string): Promise<IdeaAnswerResult> {
    const { idea } = this.idea(id);
    const open = idea.items.filter((i) => i.status !== 'done');
    if (!open.length) throw new IdeaError(409, 'Every item is done');
    const next = open.find((i) => i.status !== 'working' && depsDone(idea, i.id)) ?? open[0]!;
    return this.answer(id, next.id, next.status === 'failed' ? 'retry' : 'start');
  }

  /**
   * The first item of a checklist being started together with its planning agent (`startIdeaChecklist`): its prompt,
   * to go in the agent's first message, and `started` to record it running on that agent. Null when the next item is
   * not a document item that is waiting to start (done, running, failed, or the brand item).
   */
  kickoff(id: string): ReturnType<IdeaChecklistHooks['kickoff']> {
    const idea = this.deps.home.get(id);
    const root = idea ? this.deps.home.root(id) : null;
    if (!idea || !root || idea.graduatedTo) return null;
    const next = idea.items.find((i) => i.status !== 'done') ?? null;
    if (!next || !isDoc(next.id) || next.status !== 'todo' || getStoredIdea(id)?.items?.[next.id]?.status) return null;
    const file = itemPath(root, id, next.id);
    const prompt = docPrompt(idea, root, next.id);
    // Asked for now: output written from here on counts, even when the agent is quick.
    const startedAt = this.deps.now();
    const item = next.id;
    return {
      prompt,
      started: (paneId) =>
        this.locked(id, async () => {
          this.patch(id, item, { status: 'working', paneId, startedAt, detail: workingDetail(item, file), progress: null, reviewAt: null, nudgedAt: null });
          this.deps.home.check(true);
          this.publishCards();
        }),
    };
  }

  /**
   * A card's outcome button (`POST /attention/outcome` on an `idea:` card): retry/done → retry; request-changes →
   * redirect with the note; approve → approve (an item an earlier version left in review). The apps' generic buttons
   * work on idea cards with no new code.
   */
  async decideOutcome(cardId: string, kind: string, note: string | null): Promise<{ decision: string; sentTo: string | null }> {
    const m = /^idea:([^:]+):(research|prd|flows|screens|landing|brand)$/.exec(cardId);
    if (!m) throw new IdeaError(404, 'no such idea card');
    const choice: IdeaChoice | null = kind === 'approve' ? 'approve' : kind === 'request-changes' ? 'redirect' : kind === 'retry' || kind === 'done' ? 'retry' : null;
    if (!choice) throw new IdeaError(400, `${kind} does not apply to an idea card`);
    const out = await this.answer(m[1]!, m[2]!, choice, note);
    return { decision: kind, sentTo: out.sentTo };
  }

  /**
   * A quick reply typed into the idea's chat, in the apps' card-reply format
   * (`Re: <title> (approval idea:<id>:<item>) — <option label>`): answered as that option instead of sent to the agent.
   * Null when the text is not a reply to one of this idea's open cards.
   */
  async replyToCard(id: string, text: string): Promise<IdeaAnswerResult | null> {
    const m = /\(approval (idea:[^\s)]+)\)\s*[—–-]\s*(.+)$/s.exec(text.trim());
    if (!m) return null;
    const card = this.current.find((c) => c.id === m[1] && c.ideaId === id);
    if (!card) return null;
    const said = m[2]!.trim().toLowerCase();
    const opt = card.options.find((o) => o.label.toLowerCase() === said || o.key === said);
    if (!opt) return null;
    const item = card.id.split(':').at(-1)!;
    return this.answer(id, item, opt.key, opt.key === 'redirect' ? null : undefined);
  }

  // ---- Cards ----

  /**
   * Every open idea card. Only real blockers: a run that stopped or could not start (Retry), and an agent stuck on a
   * terminal prompt. Nothing waits on your approval.
   */
  cards(): AttentionItem[] {
    let ideas: Idea[] = [];
    try {
      ideas = this.deps.home.list();
    } catch {
      return [];
    }
    const out: AttentionItem[] = [];
    for (const idea of ideas) {
      if (idea.graduatedTo) continue;
      const sp = this.stuckByIdea.get(idea.id);
      if (sp) out.push(stuckCard(idea, sp));
      const stored = getStoredIdea(idea.id);
      for (const it of idea.items) {
        const s = stored?.items?.[it.id];
        const card = this.cardFor(idea, it, s ?? {}, stored);
        if (card) out.push(card);
      }
    }
    return out.sort((a, b) => b.at - a.at);
  }

  private cardFor(idea: Idea, it: IdeaItem, s: StoredItem, stored: StoredIdea | null): AttentionItem | null {
    if (it.status !== 'failed') return null;
    return {
      id: `idea:${idea.id}:${it.id}`,
      workspaceId: IDEAS_ATTENTION_SCOPE,
      ideaId: idea.id,
      kind: 'approval',
      at: s.reviewAt ?? stored?.updatedAt ?? Date.parse(idea.updatedAt),
      orchestratorId: null,
      paneId: s.paneId ?? idea.agentPaneId ?? null,
      requestId: null,
      pr: null,
      title: `${it.label} stopped · ${idea.name}`,
      summary: s.detail ?? 'Its agent stopped before it finished.',
      // The step's last preview, when an earlier run left one: what it had got to.
      ...(it.preview ? { media: [{ kind: 'image' as const, url: it.preview, caption: `${it.label} · last preview`, source: 'artifact' as const }] } : {}),
      options: [{ key: 'retry', label: 'Retry', description: 'Run it again' }],
      actions: ['retry'],
    };
  }
  /** Push the idea cards as the `attention` event of the Ideas scope when they changed. */
  publishCards(force = false) {
    const cards = this.cards();
    const json = JSON.stringify(cards);
    this.current = cards;
    if (!force && json === this.lastCards) return;
    this.lastCards = json;
    this.deps.emit({ type: 'attention', workspaceId: IDEAS_ATTENTION_SCOPE, items: cards });
  }

  /** The open idea cards, as last published. */
  list(): AttentionItem[] {
    return this.current;
  }

  /** Watch every few seconds (and on demand: `soon`). Wires the `/attention/outcome` hook. */
  start(pollMs = 3000) {
    // Ideas show "Needs you" while an agent of theirs is stuck (home.ts `buildIdea`).
    if ('stuckOf' in this.deps.home) (this.deps.home as IdeasHome).stuckOf = (id) => this.stuckOf(id);
    // A stuck prompt answered from a card: re-read now, so the card and "Needs you" go at once.
    stuckPrompts.onChange((pane) => {
      if (this.stuckPanes.has(pane)) void this.tick();
    });
    ideaCards.decide = (id, kind, note) => this.decideOutcome(id, kind, note);
    // A new idea starts its checklist with its agent (agent.ts `startIdeaChecklist`).
    ideaChecklist.hooks = { kickoff: (id) => this.kickoff(id), startNext: (id) => this.startNext(id) };
    if (this.timer) return;
    this.publishCards(true);
    this.timer = setInterval(() => void this.tick(), pollMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The landing item's error when the /awwwards skill is not installed. */
export const LANDING_SKILL_ERROR = 'awwwards skill not installed. It ships in the repo at plugins/claude-code/skills/awwwards; check that ~/.claude/skills/awwwards links to it (restart Shephrd), then Retry.';

/** What a document run's item says while its agent works. */
function workingDetail(item: IdeaItemId, file: string): string {
  if (item === 'landing') return `The planning agent is building the landing page in ${file} with /awwwards`;
  if (item === 'research') return `The planning agent is researching competitors and users for ${file}`;
  return `The planning agent is writing ${file}`;
}

/**
 * The card for an idea agent stuck on a terminal prompt (`stuck:<ideaId>:<prompt id>`, kind `blocked`): its question and
 * options, answered with `POST /api/screen-prompts/:id/answer` (prompts/stuck.ts). It goes when the screen moves on.
 */
export function stuckCard(idea: Idea, sp: ScreenPrompt): AttentionItem {
  return {
    id: `stuck:${idea.id}:${sp.id}`,
    workspaceId: IDEAS_ATTENTION_SCOPE,
    ideaId: idea.id,
    kind: 'blocked',
    title: sp.question ? `${sp.question} · ${idea.name}` : `${idea.name}: its agent is stuck on its terminal`,
    summary: sp.detail ?? (sp.kind === 'unknown' ? "It is waiting on something Shephrd can't read as a choice. Its screen is below; type a reply." : ''),
    at: sp.at,
    orchestratorId: null,
    paneId: sp.paneId,
    requestId: null,
    pr: null,
    options: sp.options,
    actions: ['answer'],
    screenPrompt: sp,
  };
}

// ---- The real world ------------------------------------------------------------------------

/** Commit `files` in the idea's repo, on `main` only (a repo on another branch is left alone), when anything changed. */
export async function commitIdeaFiles(root: string, files: string[], message: string): Promise<void> {
  const git = (args: string[]) => run('git', ['-C', root, ...args], { timeout: 20_000 });
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
  if (branch !== 'main') return void console.error(`[ideas] ${path.basename(root)}: on ${branch || 'a detached HEAD'}, not main; "${message}" was not committed`);
  const present = files.filter((f) => fs.existsSync(path.join(root, f)));
  if (!present.length) return;
  await git(['add', '-A', '--', ...present]);
  const staged = await git(['diff', '--cached', '--quiet', '--', ...present]).then(
    () => false,
    () => true,
  );
  if (!staged) return;
  await git(['commit', '-q', '-m', message, '--', ...present]);
}

/** A Codex tab for an idea job: in the `Ideas` workspace, in the idea folder, briefed once it is ready. */
export async function startCodexJob(fleet: Pick<Fleet, 'sync'>, id: string, root: string, tabLabel: string, prompt: string): Promise<string> {
  const dir = ideasHome.dir();
  if (!dir) throw new IdeaError(404, 'No ideas folder');
  const workspaceId = await ensureIdeasWorkspace(fleet, dir);
  const tab = await createTab(workspaceId, root, tabLabel.slice(0, 48));
  try {
    await stampPane(tab.paneId, { [ROLE_TOKEN]: IDEAS_ROLE, [IDEA_JOB_TOKEN]: id });
    await startWhenShellReady(tab.paneId, 'codex', freeAgentName('codex', await getSnapshot()), launchArgs('codex', workspaceId, { cwd: root, paneId: tab.paneId }));
  } catch (err) {
    await closeTab(tab.tabId).catch(() => {});
    throw err;
  }
  // Codex asks to trust a folder it hasn't seen: answered only for this idea's own folder. Its hook review is answered
  // "Continue without trusting" (agent.ts `acceptIdeaFolderTrust`): there is no Workspace card to leave it to.
  acceptIdeaFolderTrust(tab.paneId, root, dir);
  deliverWhenReady(tab.paneId, prompt);
  await fleet.sync().catch(() => {});
  return tab.paneId;
}

/** The pipeline's deps over the live fleet, herdr, artifacts and git. */
export function fleetDeps(fleet: Fleet): PipelineDeps {
  const snapshot = () => (fleet as Partial<Fleet>).snapshot ?? null;
  return {
    home: ideasHome,
    planner: async (id) => (await startIdeaAgent(fleet, id)).paneId,
    codex: (id, root, tabLabel, prompt) => startCodexJob(fleet, id, root, tabLabel, prompt),
    prompt: async (pane, text) => void deliverWhenReady(pane, text),
    status: (pane) => {
      const snap = snapshot();
      if (!snap) return null;
      const a = snap.agents.find((x) => x.pane_id === pane);
      if (a) return a.agent_status;
      return snap.panes.some((p) => p.pane_id === pane) ? 'unknown' : 'gone';
    },
    close: async (pane) => {
      const snap = snapshot() ?? (await getSnapshot());
      const tab = snap.panes.find((p) => p.pane_id === pane)?.tab_id;
      if (tab) await closeTab(tab);
    },
    publish: (root, req) => {
      try {
        return publishArtifact(req, { workspaceId: IDEAS_ATTENTION_SCOPE, orchestratorId: null, ownerName: 'Ideas', isWorkspaceAgent: true, roots: [root] }).artifact.id;
      } catch (err) {
        console.error(`[ideas] publishing ${req.path} failed:`, (err as Error).message);
        return null;
      }
    },
    commit: commitIdeaFiles,
    preview: (root, doc, opts) => ensurePreview(root, doc, opts),
    billing: () => codexBilling(),
    skillPresent: (name) => requiredSkillPresent(name),
    emit: (ev) => (fleet as Partial<Fleet>).emit?.('event', ev),
    now: Date.now,
    stuck: {
      observe: (pane, agent, opts) => stuckPrompts.observe(pane, agent, opts),
      forget: (pane) => stuckPrompts.forget(pane),
      startup: (root, pane) => {
        const dir = ideasHome.dir();
        return dir ? answerOwnStartupPrompt(pane, root, dir) : Promise.resolve(false);
      },
    },
  };
}
