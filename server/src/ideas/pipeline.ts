import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentStatus, AttentionItem, AttentionMedia, Idea, IdeaBrandOption, IdeaItem, IdeaItemId, IdeaProgress, PublishArtifactRequest, ScreenPrompt, ServerEvent } from '@shephrd/shared';
import { escapeHtml } from '../artifacts/markdown.ts';
import { publishArtifact } from '../artifacts/store.ts';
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
import { MOCKUP_SIZE, brandPrompt, chosenMd, itemPrompt, mockupFormat, mockupsPrompt, parseScreens, redirectPrompt, type MockupFormat, type PromptIdea, type ScreenEntry } from './prompts.ts';
import { getStoredIdea, updateStoredIdea, type StoredIdea, type StoredItem } from './store.ts';

/**
 * The idea checklist pipeline (#79): PRD → User flows → Screens → Logo & branding, in that order, each gated on your
 * approval through a "Needs you" card. An item is checked (`[x]` in IDEA.md, `setChecked`) only when its output exists
 * **and** you approved it.
 *
 * - **PRD, flows, screens** are written by the idea's planning agent (Claude Code, `agent.ts`) into the path IDEA.md names
 *   (`docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md` by default). An item runs when you start it (`start`, or
 *   `POST /ideas/:id/pipeline`) or when the item before it is approved; and when the planning agent writes the next
 *   item's file on its own (after talking it through with you), that is picked up too. The output counts once the file
 *   is non-trivial (> 300 bytes; SCREENS.md needs at least one `## S01 — Name` heading) **and** the agent is idle;
 *   for a run Shephrd asked for, the file must also have been written after it asked. Never on the agent's word alone.
 *   The file is published as an artifact and the card offers Approve / Redirect (screens: also Approve + generate
 *   mockups, with the estimate).
 * - **Screen mockups** (optional, after Screens is approved): a Codex tab draws `design/screens/<S01>-<slug>.png` per
 *   screen with `$imagegen`; progress is the count of real PNGs written since it started (`IdeaItem.progress`); at the
 *   end `design/screens/index.html` (a gallery) is published as an artifact. They never block the checklist.
 * - **Logo & branding**: first a card with the estimate ("3 images · ~3 min · ChatGPT plan quota"), since it is image
 *   work; on Start a Codex tab writes `design/brand/option-{1,2,3}/{brand.json,brand.md,logo.png}`. Then a card with the
 *   3 logos as media and `1: <name>`, `2: …`, `3: …`, `Re-roll` (and a free-text redirect). A pick writes
 *   `design/brand/CHOSEN.md`, sets `brandChoice` and checks the item.
 *
 * Every approved item's files and IDEA.md are committed in the idea's repo, on `main` only (`idea: <item> approved`).
 * State lives in IDEA.md (done) and the `ideas` store row (working / review / failed, panes, gate, mockups), so a restart
 * resumes: a run whose pane is still alive is watched again, never started twice. Cards are pushed as the SSE
 * `attention` event for the Ideas scope (`workspaceId: "ideas"`, each card with `ideaId`) and listed by
 * `GET /attention/ideas`; answers come from `POST /ideas/:id/answer`, `POST /attention/outcome` (approve /
 * request-changes / retry on the card's id), or a quick-reply chat message to the idea's agent.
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

export type IdeaChoice = 'start' | 'approve' | 'approve-mockups' | 'redirect' | '1' | '2' | '3' | 'reroll' | 'skip' | 'retry';
export const IDEA_CHOICES: readonly IdeaChoice[] = ['start', 'approve', 'approve-mockups', 'redirect', '1', '2', '3', 'reroll', 'skip', 'retry'];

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
  emit(ev: ServerEvent): void;
  now(): number;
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
export function readBrandJson(file: string): { name: string; tagline: string; palette: { name: string; hex: string }[] } | null {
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
    return { name, tagline, palette };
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
const isDoc = (item: IdeaItemId) => item !== 'brand';
const promptIdea = (idea: Idea): PromptIdea => ({ id: idea.id, name: idea.name, pitch: idea.pitch });
const nextOf = (idea: Idea) => idea.items.find((i) => i.status !== 'done') ?? null;
const ready = (st: AgentStatus | 'gone' | null) => st === 'idle' || st === 'done';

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

  /** Look at every idea once: finish runs whose output is there, follow mockups, then publish the cards. */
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
        this.patch(id, it.id, { status: null, gate: null, detail: it.id === 'screens' ? (s.detail ?? null) : null, startedAt: null });
        changed = true;
      }
    }
    if (await this.tickMockups(idea, root)) changed = true;

    const next = nextOf(idea);
    const s = next ? (stored?.items?.[next.id] ?? {}) : null;
    if (next && s) {
      if (s.status === 'working') changed = (await this.tickWorking(idea, root, next.id, s)) || changed;
      else if (!s.status && isDoc(next.id) && idea.agentPaneId && ready(this.deps.status(idea.agentPaneId))) {
        // Written by the planning agent on its own (after talking it through): ready for review once it is idle.
        const file = itemPath(root, id, next.id);
        if (this.produced(root, next.id, file, null)) {
          await this.toReview(idea, root, next.id, { ...s, paneId: idea.agentPaneId });
          changed = true;
        }
      }
    }
    if (changed) this.deps.home.check(true);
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
      // approved, so its item is not `working`: it was never read, and a stuck mockups tab sat silent).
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

  /** Whether an item's output is there (and, for a run, written after it was asked for). */
  private produced(root: string, item: IdeaItemId, file: string, since: number | null): boolean {
    if (item === 'brand') return brandDone(root, since) === LOGO_OPTIONS;
    const text = docOutput(root, file, since);
    return !!text && (item !== 'screens' || parseScreens(text).length > 0);
  }

  private async tickWorking(idea: Idea, root: string, item: IdeaItemId, s: StoredItem): Promise<boolean> {
    const pane = s.paneId ?? null;
    let st = pane ? this.deps.status(pane) : 'gone';
    if (st === null) return false;
    if (st === 'gone') {
      // The planning agent was restarted: follow it to its new pane rather than fail.
      if (isDoc(item) && idea.agentPaneId && idea.agentPaneId !== pane) {
        this.patch(idea.id, item, { paneId: idea.agentPaneId });
        return true;
      }
      // A Codex tab that finished and was closed by hand still counts when everything is there.
      if (!(item === 'brand' && this.produced(root, item, '', s.startedAt ?? null))) {
        this.patch(idea.id, item, { status: 'failed', detail: 'Its agent stopped before it finished. Retry to run it again.' });
        return true;
      }
      st = 'done';
    }
    let changed = false;
    if (item === 'brand') {
      const done = brandDone(root, s.startedAt ?? null);
      if (done !== (s.progress?.done ?? -1)) {
        this.patch(idea.id, item, { progress: { done, total: LOGO_OPTIONS, current: done < LOGO_OPTIONS ? `Option ${done + 1}` : null } });
        changed = true;
      }
    }
    if (!ready(st)) return changed;
    const file = isDoc(item) ? itemPath(root, idea.id, item) : '';
    if (!this.produced(root, item, file, s.startedAt ?? null)) return changed;
    await this.toReview(idea, root, item, s);
    return true;
  }

  /** The output is there and its agent is idle: publish it and open its card. */
  private async toReview(idea: Idea, root: string, item: IdeaItemId, s: StoredItem) {
    const now = this.deps.now();
    if (item === 'brand') {
      const options = readBrandOptions(root, idea.id, s.startedAt ?? null) ?? readBrandOptions(root, idea.id) ?? [];
      this.patch(idea.id, item, { status: 'review', reviewAt: now, detail: 'Waiting on your pick of 3 directions', progress: { done: LOGO_OPTIONS, total: LOGO_OPTIONS, current: null }, paneId: s.paneId ?? null }, { brandOptions: options });
      return;
    }
    const file = itemPath(root, idea.id, item);
    const artifactId = this.deps.publish(root, { path: file, title: `${idea.name} — ${label(item)}`, kind: item === 'prd' ? 'plan' : 'report', summary: `${label(item)} for the idea "${idea.name}" (${file})`, ...(s.artifactId ? { id: s.artifactId } : {}) });
    const extra: Partial<StoredIdea> = {};
    if (item === 'screens') {
      const screens = parseScreens(docOutput(root, file) ?? '');
      extra.estimate = estimate({ logos: idea.items.find((i) => i.id === 'brand')?.status === 'done' ? 0 : LOGO_OPTIONS, screens: screens.length }, this.deps.billing());
    }
    this.patch(idea.id, item, { status: 'review', reviewAt: now, detail: 'Waiting on your approval', artifactId: artifactId ?? s.artifactId ?? null, paneId: s.paneId ?? null, progress: null }, extra);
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

  /** Run a document item on the planning agent (a start, a retry). */
  private async runDoc(idea: Idea, root: string, item: IdeaItemId, prompt?: string): Promise<string> {
    const file = itemPath(root, idea.id, item);
    const before = item === 'flows' ? 'prd' : item === 'screens' ? 'flows' : null;
    const pane = await this.deps.planner(idea.id);
    const startedAt = this.deps.now();
    await this.deps.prompt(pane, prompt ?? itemPrompt(item, promptIdea(idea), file, before ? itemPath(root, idea.id, before) : null));
    this.patch(idea.id, item, { status: 'working', paneId: pane, startedAt, detail: `The planning agent is writing ${file}`, progress: null, reviewAt: null });
    return pane;
  }

  /** Open the brand item's go-ahead card, with what its image work will take. */
  private gateBrand(idea: Idea) {
    const est = estimate({ logos: LOGO_OPTIONS, screens: 0 }, this.deps.billing());
    this.patch(idea.id, 'brand', { gate: true, status: null, detail: `Ready to draw ${LOGO_OPTIONS} logo options: ${estimateLine(est)}` }, { estimate: est });
  }

  /** Start (or redo) the brand options on Codex: its existing tab when it is still there, else a new one. */
  private async runBrand(idea: Idea, root: string, opts: { reroll?: boolean; note?: string | null } = {}): Promise<string> {
    const est = estimate({ logos: LOGO_OPTIONS, screens: 0 }, this.deps.billing());
    const stored = getStoredIdea(idea.id)?.items?.brand;
    const prd = idea.items.find((i) => i.id === 'prd')?.files.find((f) => f.endsWith('.md')) ?? null;
    const prompt = brandPrompt(promptIdea(idea), { prd, reroll: opts.reroll, note: opts.note ?? null });
    const startedAt = this.deps.now();
    let pane = stored?.paneId ?? null;
    const st = pane ? this.deps.status(pane) : 'gone';
    if (pane && st !== 'gone' && st !== null) await this.deps.prompt(pane, prompt);
    else pane = await this.deps.codex(idea.id, root, `${idea.name.slice(0, 32)} · brand`, prompt);
    this.patch(
      idea.id,
      'brand',
      { status: 'working', gate: null, paneId: pane, startedAt, reviewAt: null, progress: { done: 0, total: LOGO_OPTIONS, current: 'Option 1' }, detail: `Codex is drawing ${LOGO_OPTIONS} logo options (${estimateLine(est)})` },
      { estimate: est, brandOptions: undefined, brandChoice: null },
    );
    return pane;
  }

  /** Phone-portrait or desktop/web-landscape mockups for this idea, from its SCREENS.md and PRD (`mockupFormat`). */
  private mockupFormatOf(root: string, id: string): MockupFormat {
    return mockupFormat(docOutput(root, itemPath(root, id, 'screens')), docOutput(root, itemPath(root, id, 'prd')));
  }

  /** Start the screen mockups on a new Codex tab (after Screens was approved). Returns its pane, or null when no screens. */
  private async runMockups(idea: Idea, root: string): Promise<string | null> {
    const file = itemPath(root, idea.id, 'screens');
    const screens = parseScreens(docOutput(root, file) ?? '');
    if (!screens.length) return null;
    const brandChosen = fs.existsSync(path.join(root, 'design', 'brand', 'CHOSEN.md')) ? 'design/brand/CHOSEN.md' : null;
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

  /** Check an approved item in IDEA.md and commit its files. */
  private async approve(idea: Idea, root: string, item: IdeaItemId, extraFiles: string[] = []) {
    const md = path.join(root, 'IDEA.md');
    if (fs.statSync(md).size > 256 * 1024) throw new IdeaError(413, 'IDEA.md is too large to edit safely');
    const text = fs.readFileSync(md, 'utf8');
    const next = setChecked(text, item, true);
    if (next !== text) fs.writeFileSync(md, next);
    const files = [...new Set([...(idea.items.find((i) => i.id === item)?.files ?? []), ...extraFiles, 'IDEA.md'])];
    await this.deps.commit(root, files, `idea: ${label(item)} approved`).catch((err) => console.error(`[ideas] ${idea.id}: commit failed:`, (err as Error).message));
    this.patch(idea.id, item, { status: null, gate: null, startedAt: null, detail: null });
  }

  /** After an approval: the next item starts (a document on the planning agent; the brand item waits on its go-ahead). */
  private async advance(id: string) {
    const { idea, root } = this.idea(id);
    const next = nextOf(idea);
    if (!next || next.status === 'working' || next.status === 'review') return;
    if (next.id === 'brand') this.gateBrand(idea);
    else await this.runDoc(idea, root, next.id);
  }

  /**
   * Your answer on an idea card (`POST /ideas/:id/answer`): `start`, `approve`, `approve-mockups` (screens),
   * `redirect` (with a `note`, sent to the agent; the item reruns), `1`/`2`/`3` (the brand pick), `reroll`, `skip`
   * (the brand go-ahead), `retry` (a failed run). Throws `IdeaError` 400 / 404 / 409.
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
      this.deps.home.check(true);
      this.publishCards();
      return out;
    });
  }

  private async answerLocked(id: string, item: IdeaItemId, choice: IdeaChoice, note: string | null): Promise<IdeaAnswerResult> {
    const { idea, root } = this.idea(id);
    const it = idea.items.find((i) => i.id === item)!;
    const s = getStoredIdea(id)?.items?.[item] ?? {};
    const next = nextOf(idea);
    const result = (sentTo: string | null): IdeaAnswerResult => ({ ok: true, item, status: this.deps.home.get(id)?.items.find((i) => i.id === item)?.status ?? it.status, sentTo });
    const conflict = (why: string) => new IdeaError(409, `${label(item)}: ${why}`);

    if (choice === 'start' || choice === 'retry') {
      if (it.status === 'done') throw conflict('already done');
      if (next?.id !== item) throw conflict(`${next ? label(next.id) : 'an earlier item'} comes first`);
      if (choice === 'retry' && it.status !== 'failed') throw conflict('only a failed run can be retried');
      if (choice === 'start' && (it.status === 'working' || it.status === 'review')) throw conflict(`already ${it.status === 'working' ? 'running' : 'waiting on your approval'}`);
      if (isDoc(item)) return result(await this.runDoc(idea, root, item));
      // The brand item's image work starts only from its go-ahead card, which shows the estimate.
      if (choice === 'start' && !s.gate) {
        this.gateBrand(idea);
        return result(null);
      }
      return result(await this.runBrand(idea, root));
    }

    if (choice === 'skip') {
      if (item !== 'brand' || !s.gate) throw conflict('nothing to skip');
      this.patch(id, item, { gate: null, detail: null });
      return result(null);
    }

    if (it.status !== 'review') throw conflict('not waiting on your answer');

    if (choice === 'redirect') {
      if (!note && item === 'brand') throw new IdeaError(400, 'note is required to redirect the logo options (or pick reroll)');
      if (item === 'brand') return result(await this.runBrand(idea, root, { note }));
      const file = itemPath(root, id, item);
      return result(await this.runDoc(idea, root, item, redirectPrompt(promptIdea(idea), label(item), file, note)));
    }

    if (choice === 'approve' || choice === 'approve-mockups') {
      if (item === 'brand') throw conflict('pick one of the options (1, 2 or 3), or reroll');
      if (choice === 'approve-mockups' && item !== 'screens') throw conflict('mockups are for Screens');
      await this.approve(idea, root, item);
      let sentTo: string | null = null;
      if (choice === 'approve-mockups') sentTo = await this.runMockups(this.idea(id).idea, root);
      await this.advance(id);
      return result(sentTo);
    }

    // The brand card: a pick or a re-roll.
    if (item !== 'brand') throw conflict(`${choice} is for Logo & branding`);
    if (choice === 'reroll') return result(await this.runBrand(idea, root, { reroll: true, note }));
    const n = Number(choice);
    const option = (getStoredIdea(id)?.brandOptions ?? readBrandOptions(root, id) ?? []).find((o) => o.n === n);
    if (!option) throw conflict(`there is no option ${n}`);
    fs.writeFileSync(path.join(root, 'design', 'brand', 'CHOSEN.md'), chosenMd(option));
    updateStoredIdea(id, { brandChoice: n }, this.deps.now());
    await this.approve(this.idea(id).idea, root, 'brand', ['design/brand/CHOSEN.md']);
    if (s.paneId && this.deps.status(s.paneId) !== 'gone') await this.deps.close(s.paneId).catch(() => {});
    this.patch(id, 'brand', { paneId: null, progress: null });
    return result(null);
  }

  /** `POST /ideas/:id/pipeline`: start the first item that isn't done (the brand item opens its go-ahead card). */
  async startNext(id: string): Promise<IdeaAnswerResult> {
    const { idea } = this.idea(id);
    const next = nextOf(idea);
    if (!next) throw new IdeaError(409, 'Every item is done');
    return this.answer(id, next.id, 'start');
  }

  /**
   * The first item of a checklist being started together with its planning agent (`startIdeaChecklist`): its prompt,
   * to go in the agent's first message, and `started` to record it running on that agent. Null when the next item is
   * not a document item that is waiting to start (done, running, in review, failed, or the brand item).
   */
  kickoff(id: string): ReturnType<IdeaChecklistHooks['kickoff']> {
    const idea = this.deps.home.get(id);
    const root = idea ? this.deps.home.root(id) : null;
    if (!idea || !root || idea.graduatedTo) return null;
    const next = nextOf(idea);
    if (!next || !isDoc(next.id) || next.status !== 'todo' || getStoredIdea(id)?.items?.[next.id]?.status) return null;
    const file = itemPath(root, id, next.id);
    const before = next.id === 'flows' ? 'prd' : next.id === 'screens' ? 'flows' : null;
    const prompt = itemPrompt(next.id, promptIdea(idea), file, before ? itemPath(root, id, before) : null);
    // Asked for now: output written from here on counts, even when the agent is quick.
    const startedAt = this.deps.now();
    const item = next.id;
    return {
      prompt,
      started: (paneId) =>
        this.locked(id, async () => {
          this.patch(id, item, { status: 'working', paneId, startedAt, detail: `The planning agent is writing ${file}`, progress: null, reviewAt: null });
          this.deps.home.check(true);
          this.publishCards();
        }),
    };
  }

  /**
   * A card's outcome button (`POST /attention/outcome` on an `idea:` card): approve → approve, request-changes →
   * redirect with the note, retry/done → retry. The apps' generic buttons work on idea cards with no new code.
   */
  async decideOutcome(cardId: string, kind: string, note: string | null): Promise<{ decision: string; sentTo: string | null }> {
    const m = /^idea:([^:]+):(prd|flows|screens|brand)$/.exec(cardId);
    if (!m) throw new IdeaError(404, 'no such idea card');
    const choice: IdeaChoice | null = kind === 'approve' ? 'approve' : kind === 'request-changes' ? 'redirect' : kind === 'retry' ? 'retry' : null;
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

  /** Every open idea card: an item in review, a failed run, the brand go-ahead. */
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
    const base = {
      id: `idea:${idea.id}:${it.id}`,
      workspaceId: IDEAS_ATTENTION_SCOPE,
      ideaId: idea.id,
      kind: 'approval' as const,
      at: s.reviewAt ?? stored?.updatedAt ?? Date.parse(idea.updatedAt),
      orchestratorId: null,
      paneId: s.paneId ?? idea.agentPaneId ?? null,
      requestId: null,
      pr: null,
    };
    const file = it.files[0] ?? '';
    if (it.status === 'failed') {
      return { ...base, title: `${it.label} stopped · ${idea.name}`, summary: s.detail ?? 'Its agent stopped before it finished.', options: [{ key: 'retry', label: 'Retry', description: 'Run it again' }], actions: ['retry'] };
    }
    if (it.id === 'brand' && s.gate && it.status !== 'done') {
      const est = stored?.estimate ?? estimate({ logos: LOGO_OPTIONS, screens: 0 }, this.deps.billing());
      return {
        ...base,
        title: `Draw logo options? · ${idea.name}`,
        summary: `Codex will draw ${LOGO_OPTIONS} logo & branding directions for you to pick from: ${estimateLine({ ...est, screens: 0, images: est.logos })}.`,
        options: [
          { key: 'start', label: 'Start', description: `Recommended — ${estimateLine({ ...est, screens: 0, images: est.logos })}` },
          { key: 'skip', label: 'Not now', description: 'Start it later from the idea' },
        ],
        actions: [],
      };
    }
    if (it.status !== 'review') return null;
    if (it.id === 'brand') {
      const options = stored?.brandOptions ?? [];
      const media: AttentionMedia[] = options.filter((o) => o.logoUrl).map((o) => ({ kind: 'image', url: o.logoUrl!, caption: `${o.n}: ${o.name}`, source: 'artifact' }));
      const est = estimate({ logos: LOGO_OPTIONS, screens: 0 }, this.deps.billing());
      return {
        ...base,
        title: `Pick a logo · ${idea.name}`,
        summary: options.length ? options.map((o) => `${o.n}. ${o.name}${o.tagline ? ` — ${o.tagline}` : ''}`).join('\n') : 'Three logo & branding directions are ready.',
        options: [
          ...options.map((o) => ({ key: String(o.n), label: `${o.n}: ${o.name}`, description: o.tagline || null })),
          { key: 'reroll', label: 'Re-roll', description: `3 new directions: ${estimateLine(est)}` },
        ],
        // Request changes = a free-text redirect: the options are redrawn following your note.
        actions: ['request-changes'],
        ...(media.length ? { media } : {}),
      };
    }
    const options: AttentionItem['options'] = [{ key: 'approve', label: 'Approve', description: `Recommended — checks ${it.label} off${it.id === 'screens' ? '' : ' and moves on'}` }];
    let summary = `${file || it.label} is ready. Approve it, or redirect the planning agent with a note and it rewrites it.`;
    if (it.id === 'screens') {
      const screens = stored?.estimate?.screens ?? 0;
      if (screens > 0) {
        const est = estimate({ logos: 0, screens }, stored?.estimate?.billing ?? this.deps.billing());
        options.push({ key: 'approve-mockups', label: 'Approve + generate mockups', description: `One mockup per screen: ${estimateLine(est)}` });
        summary = `${screens} screen${screens === 1 ? '' : 's'} in ${file}. Approve, or approve and have Codex draw a mockup of each (${estimateLine(est)}), or redirect with a note.`;
      }
    }
    options.push({ key: 'redirect', label: 'Redirect', description: 'Send a note back; the agent revises it' });
    return { ...base, title: `${it.label} ready · ${idea.name}`, summary, options, actions: ['approve', 'request-changes'] };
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
    prompt: async (pane, text) => deliverWhenReady(pane, text),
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
    billing: () => codexBilling(),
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
