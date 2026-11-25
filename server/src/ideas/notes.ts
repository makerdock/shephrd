import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Idea, NewIdeaResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { HerdrError } from '../herdr/client.ts';
import { startIdeaChecklist } from './agent.ts';
import { MAX_DESCRIPTION, MAX_NAME, createIdea, pitchFromDescription } from './create.ts';
import { IdeaError, ideasDirSetting, ideasHome, noteIdea } from './home.ts';
import { aiNamer, type IdeaNamer } from './naming.ts';
import { deleteIdeaNote, getIdeaNote, insertIdeaNote, updateIdeaNote } from './store.ts';

/**
 * Note ideas (#96): "a section where we have random ideas". An idea starts as a quick note, a title and a line kept in
 * Shephrd's store (`store.ts` `idea_notes`), with no folder, repo or agent. You can edit or delete it; starting its
 * checklist (`startNote`) makes it a real idea in the ideas folder through the same path as `POST /api/ideas`
 * (`createIdea`, then `startIdeaChecklist`) and drops the note. Deleting only ever deletes a note, never a folder.
 *
 * - `POST /api/ideas/notes` `{title, note?}` and the Workspace agent's `jot_idea` → `jotIdea`
 * - `PATCH /api/ideas/:id` `{title?, note?}` → `editNote`; `DELETE /api/ideas/:id` → `deleteNote`
 * - `POST /api/ideas/:id/start` → `startNote`
 */

export const NOTE_PREFIX = 'note-';

/** The `jot_idea` description (the Workspace agent's tool). */
export const JOT_IDEA_HELP =
  'Jot down a product idea as a quick note in the Ideas section, when the user mentions something they might build some day but is not starting it now ("note this idea", "remind me of this idea"). ' +
  'It is only a title and a line: no folder, no agent, nothing runs. The user starts its checklist from the idea later. For an idea they want to work on now, use start_idea_from_description instead.';

/** A note's title and note, checked: the title's first line is the title, anything after it goes in front of the note. */
export function readNote(body: unknown, prev: { title: string; note: string } | null = null): { title: string; note: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  if (b.title !== undefined && typeof b.title !== 'string') throw new IdeaError(400, 'title must be a string');
  if (b.note !== undefined && b.note !== null && typeof b.note !== 'string') throw new IdeaError(400, 'note must be a string');
  const rawTitle = typeof b.title === 'string' ? b.title.trim() : (prev?.title ?? '');
  const [first = '', ...rest] = rawTitle.split(/\r?\n/);
  const title = first.trim();
  const noteIn = typeof b.note === 'string' ? b.note.trim() : b.note === null ? '' : (prev?.note ?? '');
  const note = [rest.join('\n').trim(), noteIn].filter(Boolean).join('\n\n');
  if (!title) throw new IdeaError(400, 'title is required');
  if (title.length > MAX_NAME) throw new IdeaError(400, `title is over ${MAX_NAME} characters`);
  if (note.length > MAX_DESCRIPTION) throw new IdeaError(400, `note is over ${MAX_DESCRIPTION} characters`);
  if (title.includes('\0') || note.includes('\0')) throw new IdeaError(400, 'title and note must not contain NUL');
  return { title, note };
}

/** Jot a note idea. */
export function jotIdea(body: unknown, now = Date.now()): Idea {
  const { title, note } = readNote(body);
  const n = insertIdeaNote({ id: `${NOTE_PREFIX}${randomBytes(4).toString('hex')}`, title, note, createdAt: now, updatedAt: now });
  ideasHome.check(true);
  return noteIdea(n);
}

/** The note `id`, or a 404 (no such idea) / 409 (an idea with a folder: not a note). */
function noteOrFail(id: string) {
  const n = getIdeaNote(id);
  if (n) return n;
  if (ideasHome.get(id)) throw new IdeaError(409, 'Only a note idea can be edited or deleted here; this idea has a folder');
  throw new IdeaError(404, 'No such idea');
}

/** Change a note's title or note. */
export function editNote(id: string, body: unknown, now = Date.now()): Idea {
  const prev = noteOrFail(id);
  const next = updateIdeaNote(id, readNote(body, prev), now);
  if (!next) throw new IdeaError(404, 'No such idea');
  ideasHome.check(true);
  return noteIdea(next);
}

/** Delete a note. Never a folder idea (409). */
export function deleteNote(id: string): void {
  noteOrFail(id);
  deleteIdeaNote(id);
  ideasHome.check(true);
}

/**
 * Start a note's checklist: make it a real idea in the ideas folder (its title as the name when it is short, else an AI name as for a new idea; its note as the pitch and
 * the brief's description), start its planning agent and the first item (`startIdeaChecklist`, as for a new idea),
 * and drop the note. The result's `idea` has the new id (its folder name). The idea stays when its agent can't start
 * (`agentError`, as `POST /api/ideas`).
 */
export async function startNote(fleet: Pick<Fleet, 'sync'>, id: string, namer: IdeaNamer = aiNamer()): Promise<NewIdeaResult> {
  const n = noteOrFail(id);
  let dir = ideasHome.dir();
  if (!dir) {
    fs.mkdirSync(ideasDirSetting(), { recursive: true });
    dir = ideasHome.dir();
    if (!dir) throw new IdeaError(500, 'Could not create the ideas folder');
  }
  const description = n.note ? `${n.title}\n\n${n.note}` : n.title;
  // The title is kept as the name only when it is short; a jotted line ("a game that teaches…") is the description, and
  // the AI names the idea as for a new one (`createIdea` `autoFilledName`).
  const made = await createIdea(dir, { description, name: n.title, pitch: n.note ? pitchFromDescription(n.note) : null }, [], Date.now(), namer);
  // The note is now the idea: drop it before anything slow, so it is never listed twice.
  deleteIdeaNote(id);
  let agentError: string | null = null;
  try {
    await startIdeaChecklist(fleet, made.id, { description });
  } catch (err) {
    const e = err as HerdrError;
    agentError = e.code === 'socket' ? `herdr isn't running, so the planning agent did not start (${e.message}). Start it later from the idea.` : e.message;
    console.error(`[ideas] the planning agent for ${made.id} did not start:`, agentError);
  }
  ideasHome.check(true);
  return { idea: ideasHome.get(made.id)!, agentError };
}
