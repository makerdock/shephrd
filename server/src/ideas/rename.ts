import fs from 'node:fs';
import path from 'node:path';
import type { IdeaNameSuggestion, RenameIdeaResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { getSnapshot, renameTab } from '../herdr/client.ts';
import { IDEA_TOKEN } from '../herdr/model.ts';
import type { HerdrSnapshot, HerdrTokens } from '../herdr/types.ts';
import { IDEA_JOB_TOKEN } from './agent.ts';
import { MAX_NAME } from './create.ts';
import { IdeaError, ideasHome } from './home.ts';
import { parseIdeaMd, setIdeaName } from './idea-md.ts';
import { editNote } from './notes.ts';
import { aiNamer, type IdeaNamer } from './naming.ts';
import { commitIdeaFiles } from './pipeline.ts';
import { getIdeaNote, getStoredIdea } from './store.ts';

/**
 * Renaming an idea, and suggesting a name for it (docs/API.md "Renaming an idea").
 *
 * A rename changes the idea's display name only: the first `# ` heading of IDEA.md (where every name is read from, so
 * the Ideas list, ⌘K and every prompt the pipeline sends next follow it), committed on `main` like the pipeline's own
 * IDEA.md changes, and the labels of the idea's herdr tabs (its planning agent's, and its Codex jobs' "<name> · brand").
 * The folder and the id (its slug) are never touched, running agent or not: the id keys the store, the archive, the
 * pane stamps, the artifacts and every `shephrd://idea/<id>` link, and an agent may be working in the folder. A note
 * idea has no folder: its title is renamed.
 *
 * A suggestion is one AI naming turn over the idea's description, the same namer as a new idea (`naming.ts`
 * `aiNamer`, #151/#165): when the model can't answer, it is the description's first words, marked `heuristic`.
 */

/** What a rename needs from the outside world; tests pass their own. */
export interface RenameDeps {
  snapshot(): Promise<Pick<HerdrSnapshot, 'panes' | 'agents' | 'tabs'>>;
  renameTab(tabId: string, label: string): Promise<void>;
  commit(root: string, files: string[], message: string): Promise<void>;
}

export function renameDeps(fleet: Pick<Fleet, 'sync'>): RenameDeps {
  return {
    snapshot: getSnapshot,
    renameTab: async (tabId, label) => {
      await renameTab(tabId, label);
      await fleet.sync().catch(() => {});
    },
    commit: commitIdeaFiles,
  };
}

/** The new name, checked: one line, 1–120 characters, no control characters. */
export function readIdeaName(body: unknown): string {
  const raw = ((body ?? {}) as Record<string, unknown>).name;
  if (typeof raw !== 'string') throw new IdeaError(400, 'name is required');
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name) throw new IdeaError(400, 'name is required');
  if (name.length > MAX_NAME) throw new IdeaError(400, `name is over ${MAX_NAME} characters`);
  if (/\p{Cc}/u.test(name)) throw new IdeaError(400, 'name must not contain control characters');
  return name;
}

/** Each tab of the idea `id` and whether it is a Codex job's ("<name> · brand"), from the panes' and agents' stamps. */
export function ideaTabLabels(snap: Pick<HerdrSnapshot, 'panes' | 'agents' | 'tabs'>, id: string): { tabId: string; label: string; job: boolean }[] {
  const out = new Map<string, { tabId: string; label: string; job: boolean }>();
  const add = (tabId: string, tokens: HerdrTokens | null | undefined) => {
    if (!tabId || !tokens) return;
    const planner = tokens[IDEA_TOKEN] === id;
    const job = tokens[IDEA_JOB_TOKEN] === id;
    if (!planner && !job) return;
    const prev = out.get(tabId);
    out.set(tabId, { tabId, label: snap.tabs.find((t) => t.tab_id === tabId)?.label ?? '', job: (prev?.job ?? true) && job && !planner });
  };
  for (const p of snap.panes) add(p.tab_id, p.tokens);
  for (const a of snap.agents) add(a.tab_id, a.tokens);
  return [...out.values()];
}

/**
 * A tab's new label. The planning agent's tab is the name (48 characters, as `startIdeaAgent` makes it); a Codex job's
 * keeps what follows its " · " ("<name> · mockups"), as `IdeaPipeline` makes it.
 */
export function tabLabelFor(name: string, tab: { label: string; job: boolean }): string {
  const suffix = tab.job ? /\s·\s([^·]+)$/.exec(tab.label)?.[1]?.trim() : undefined;
  return suffix ? `${name.slice(0, 32)} · ${suffix}` : name.slice(0, 48);
}

/** Write IDEA.md through a temp file, so an agent reading it never sees half a file. */
function writeIdeaMd(root: string, text: string) {
  const file = path.join(root, 'IDEA.md');
  if (!fs.lstatSync(file).isFile()) throw new IdeaError(409, 'IDEA.md is not a plain file');
  const tmp = path.join(root, `.IDEA.md.rename-${process.pid}`);
  fs.writeFileSync(tmp, text, { flag: 'w' });
  fs.renameSync(tmp, file);
}

/**
 * Rename the idea `id` → `RenameIdeaResult`. 404 for no idea, 409 for a graduated one (it is a Workspace now). The
 * rename stands even when relabelling a tab or the commit fails (herdr down, git busy): `tabError` says so.
 */
export async function renameIdea(deps: RenameDeps, id: string, body: unknown): Promise<RenameIdeaResult> {
  const name = readIdeaName(body);
  const before = ideasHome.get(id);
  if (!before) throw new IdeaError(404, 'No such idea');
  if (before.graduatedTo || getStoredIdea(id)?.graduatedTo) throw new IdeaError(409, 'This idea graduated to a Workspace; rename the Workspace instead');

  if (getIdeaNote(id)) {
    const idea = editNote(id, { title: name });
    return { idea, previousName: before.name, tabsRenamed: 0, tabError: null };
  }

  const root = ideasHome.root(id);
  if (!root) throw new IdeaError(404, 'No such idea');
  const text = fs.readFileSync(path.join(root, 'IDEA.md'), 'utf8');
  if (parseIdeaMd(text, id).name !== name) {
    writeIdeaMd(root, setIdeaName(text, name));
    await deps.commit(root, ['IDEA.md'], `idea: rename to "${name}"`).catch((err) => console.error(`[ideas] ${id}: the rename was not committed:`, (err as Error).message));
  }

  let tabsRenamed = 0;
  const errors: string[] = [];
  try {
    for (const tab of ideaTabLabels(await deps.snapshot(), id)) {
      const label = tabLabelFor(name, tab);
      if (label === tab.label) continue;
      try {
        await deps.renameTab(tab.tabId, label);
        tabsRenamed++;
      } catch (err) {
        errors.push((err as Error).message);
      }
    }
  } catch (err) {
    errors.push((err as Error).message);
  }
  if (errors.length) console.error(`[ideas] ${id}: relabelling its tabs failed:`, errors.join('; '));
  ideasHome.check(true);
  return { idea: ideasHome.get(id)!, previousName: before.name, tabsRenamed, tabError: errors.length ? `Renamed, but ${errors.length === 1 ? 'a tab' : 'some tabs'} kept the old label: ${errors[0]}` : null };
}

/** What the idea is about, for the namer: the original description (docs/brief/DESCRIPTION.md), else the pitch. */
export function ideaDescription(id: string): string {
  const note = getIdeaNote(id);
  if (note) return note.note ? `${note.title}\n\n${note.note}` : note.title;
  const idea = ideasHome.get(id);
  if (!idea) throw new IdeaError(404, 'No such idea');
  const root = ideasHome.root(id);
  if (root) {
    try {
      const file = path.join(root, 'docs', 'brief', 'DESCRIPTION.md');
      if (fs.lstatSync(file).isFile()) {
        // Its first line is `# <name at creation>`: the name we are replacing, so the model never sees it.
        const body = fs.readFileSync(file, 'utf8').slice(0, 16_000).replace(/^#\s[^\n]*\n+/, '').replace(/\n## Attachments[\s\S]*$/, '').trim();
        if (body) return body;
      }
    } catch {
      // No brief: the pitch below.
    }
  }
  return idea.pitch.trim() || idea.name;
}

/** A name for the idea `id` (not saved). Never fails for a real idea: the heuristic name when the model can't answer. */
export async function suggestIdeaName(id: string, namer: IdeaNamer = aiNamer()): Promise<IdeaNameSuggestion> {
  const idea = ideasHome.get(id);
  if (!idea) throw new IdeaError(404, 'No such idea');
  if (idea.graduatedTo) throw new IdeaError(409, 'This idea graduated to a Workspace');
  const got = await namer(ideaDescription(id));
  return { name: got.name, source: got.source };
}
