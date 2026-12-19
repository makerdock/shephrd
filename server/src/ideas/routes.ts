import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import type { LanDevice, NewIdeaResult, SessionChat, StartIdeaAgentResult } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { HerdrError } from '../herdr/client.ts';
import { promptPane } from '../cloud/prompt.ts';
import { ScopeError, resolveCaller } from '../hierarchy/scope.ts';
import { RateLimiter } from '../lan/pairing.ts';
import { pageOf, pageQuery } from '../transcripts/page.ts';
import { MAX_UPLOAD_BYTES, UPLOADS_PER_MINUTE, UPLOAD_TYPES, UploadError, attachmentPaths, declaredType, storeUpload, withAttachments } from '../uploads/uploads.ts';
import { IDEAS_UPLOAD_KEY, newIdea, startIdeaAgent } from './agent.ts';
import { IdeaError, ideaFile, ideasHome } from './home.ts';
import { IdeaPipeline, fleetDeps } from './pipeline.ts';
import { setLiveIdeaPipeline } from './job-caller.ts';
import { IdeaArchiver, fleetArchiveDeps } from './archive.ts';
import { type GraduateDeps, graduateDeps, graduateIdea, previewGraduation } from './graduate.ts';
import { deleteNote, editNote, jotIdea, startNote } from './notes.ts';
import { getIdeaNote } from './store.ts';
import { type RenameDeps, renameDeps, renameIdea, suggestIdeaName } from './rename.ts';
import type { IdeaNamer } from './naming.ts';
import { claimClientId, clientIdOf, releaseClientId } from '../http/client-ids.ts';

/**
 * Ideas over HTTP (docs/API.md "Ideas"). Every route is also on the phone's LAN allowlist (lan/app.ts), so ids and paths
 * are checked here, never trusted: an id is one folder name that is a real direct child of the ideas folder with an
 * IDEA.md (`ideaRoot`), and a file is an image or Markdown file inside that folder (`ideaFile`).
 *
 * - `GET /ideas` → `Idea[]`; `GET /ideas/:id` → `Idea`.
 * - `POST /ideas` (`NewIdeaRequest`) → `NewIdeaResult`: makes the idea and starts its planning agent.
 * - `POST /ideas/uploads`: an image for a new idea or an idea chat (raw bytes, as `POST /workspaces/:id/uploads`).
 * - `GET /ideas/:id/files/<path>`: an image or Markdown file of the idea.
 * - `POST /ideas/:id/agent` (`StartIdeaAgentRequest`) → `StartIdeaAgentResult`: start (or restart) its planning agent.
 * - `GET /ideas/:id/chat` → `SessionChat` (its agent's transcript, paged); `POST /ideas/:id/messages` `{text, attachments?}`.
 * - `POST /mcp/ideas`: the MCP tool `start_idea_from_description`, for an agent in a herdr pane (`X-Shephrd-Pane`).
 * - The checklist pipeline (pipeline.ts): `POST /ideas/:id/answer` `{item, choice, note?}` answers an idea card,
 *   `POST /ideas/:id/pipeline` starts the first item not done, `GET /attention/ideas` lists the open idea cards. A
 *   message to the idea's agent in the card-reply format answers that card instead.
 * - Note ideas (notes.ts, #96): `POST /ideas/notes` `{title, note?}` → `Idea` (`stage: "note"`, no folder, no agent);
 *   `PATCH /ideas/:id` `{title?, note?}` and `DELETE /ideas/:id` (notes only: 409 for an idea with a folder);
 *   `POST /ideas/:id/start` → `NewIdeaResult`: makes the note a real idea and starts its checklist, like `POST /ideas`.
 * - `POST /ideas` (and the MCP tool) start the new idea's checklist with its agent (`startIdeaChecklist`, #96).
 * - Graduation (graduate.ts): `GET /ideas/:id/graduate` → `GraduateIdeaPreview` (where it would move, whether it can),
 *   `POST /ideas/:id/graduate` → `GraduateIdeaResult` (moves it, opens its Workspace, briefs the Workspace agent, puts
 *   up the GitHub card). The MCP tool `graduate_idea` posts the same.
 * - Renaming (rename.ts): `POST /ideas/:id/rename` `{name}` → `RenameIdeaResult` (IDEA.md's title and the agents' tab
 *   labels; never the folder or id), `POST /ideas/:id/suggest-name` → `IdeaNameSuggestion` (the AI name, else the
 *   heuristic one; nothing saved).
 * - Archiving (archive.ts): `POST /ideas/:id/archive` `{archived}` → `Idea`: archive it (its idle agents stop; its folder
 *   is never touched) or bring it back. The hourly sweep archives graduated and stale ideas on its own.
 */

function fail(res: Response, err: unknown) {
  if (err instanceof IdeaError || err instanceof UploadError || err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
  const status = err instanceof HerdrError && err.code === 'socket' ? 503 : 500;
  res.status(status).json({ error: (err as Error).message });
}

/** How each servable file goes out. SVG can hold script: it is sent with a policy that runs none. */
const TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
};
const FILE_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};

export function ideasRouter(fleet: Fleet, opts: { now?: () => number; pipeline?: IdeaPipeline; graduate?: GraduateDeps; archiver?: IdeaArchiver; rename?: RenameDeps; namer?: IdeaNamer } = {}) {
  const r = express.Router();
  const graduation = opts.graduate ?? graduateDeps(fleet);
  // Started (the sweep) by index.ts, which passes it; otherwise only the route uses it.
  const archiver = opts.archiver ?? new IdeaArchiver(fleetArchiveDeps(fleet));
  const renaming = opts.rename ?? renameDeps(fleet);
  const limiter = new RateLimiter(UPLOADS_PER_MINUTE, 60_000, opts.now);
  // The checklist pipeline over the live fleet: watched every few seconds and on every ideas change.
  const pipeline = opts.pipeline ?? new IdeaPipeline(fleetDeps(fleet));
  if (!opts.pipeline) {
    pipeline.start();
    ideasHome.on('ideas', () => void pipeline.tick());
    setLiveIdeaPipeline(pipeline);
  }

  /** The idea's live agent pane, or a 404 already sent. */
  const agentPane = (req: Request, res: Response): string | null => {
    const idea = ideasHome.get(String(req.params.id));
    const error = !idea ? 'No such idea' : !idea.agentPaneId ? 'This idea has no planning agent running; start it with POST /api/ideas/:id/agent' : null;
    if (error) res.status(404).json({ error });
    return idea?.agentPaneId ?? null;
  };

  r.get('/ideas', (_req, res) => {
    try {
      res.json(ideasHome.list());
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/ideas', async (req, res) => {
    try {
      const body: NewIdeaResult = await newIdea(fleet, req.body);
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  /** Jot a note idea (`{title, note?}`) → `Idea`. Registered before `/ideas/:id…`, like uploads. */
  r.post('/ideas/notes', (req, res) => {
    try {
      res.json(jotIdea(req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  // Registered before `/ideas/:id…` so "uploads" is never read as an idea id.
  r.post(
    '/ideas/uploads',
    (req: Request, res: Response, next) => {
      // Answered without reading the body, so don't keep the socket for the rest of it.
      res.setHeader('Connection', 'close');
      if (!declaredType(req.headers['content-type'])) return void res.status(415).json({ error: `Content-Type must be one of ${UPLOAD_TYPES.join(', ')}` });
      const declaredLength = Number(req.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) return void res.status(413).json({ error: `over ${MAX_UPLOAD_BYTES / 1048576} MB` });
      const device = res.locals.device as LanDevice | undefined;
      if (!limiter.hit(device ? `device:${device.id}` : 'local')) {
        res.setHeader('Retry-After', '60');
        return void res.status(429).json({ error: 'too many uploads; wait a minute' });
      }
      res.removeHeader('Connection');
      next();
    },
    express.raw({ type: () => true, limit: MAX_UPLOAD_BYTES }),
    async (req: Request, res: Response) => {
      try {
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        res.json(await storeUpload(IDEAS_UPLOAD_KEY, body, declaredType(req.headers['content-type'])!));
      } catch (err) {
        fail(res, err);
      }
    },
  );

  r.get('/ideas/:id', (req, res) => {
    try {
      const idea = ideasHome.get(req.params.id);
      if (!idea) return void res.status(404).json({ error: 'No such idea' });
      res.json(idea);
    } catch (err) {
      fail(res, err);
    }
  });

  /** Edit a note idea's title or note → `Idea` (409 for an idea with a folder). */
  r.patch('/ideas/:id', (req, res) => {
    try {
      res.json(editNote(String(req.params.id), req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  /** Delete a note idea → `{ok}`. Never a folder: 409 for an idea that has one. */
  r.delete('/ideas/:id', (req, res) => {
    try {
      deleteNote(String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      fail(res, err);
    }
  });

  /** Start a note's checklist → `NewIdeaResult` (the new idea, under its folder name). */
  r.post('/ideas/:id/start', async (req, res) => {
    try {
      res.json(await startNote(fleet, String(req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/ideas/:id/files/*file', (req, res) => {
    try {
      const root = ideasHome.root(String(req.params.id));
      const rel = ((req.params as { file?: string[] }).file ?? []).join('/');
      const full = root ? ideaFile(root, rel) : null;
      if (!full) return void res.status(404).json({ error: 'Not found' });
      res.status(200).set(FILE_HEADERS).set('Content-Type', TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream');
      res.send(fs.readFileSync(full));
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/ideas/:id/agent', async (req, res) => {
    try {
      const out: StartIdeaAgentResult = await startIdeaAgent(fleet, String(req.params.id), { restart: req.body?.restart === true });
      res.json(out);
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/ideas/:id/chat', async (req, res) => {
    try {
      const pane = agentPane(req, res);
      if (!pane) return;
      const content = await fleet.content(pane);
      if (!content) return void res.status(404).json({ error: 'agent not found' });
      const page = pageQuery(req.query);
      const body: SessionChat = { paneId: pane, ...(page && content.mode === 'transcript' ? { ...content, ...pageOf(content.messages, page) } : content) };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{text, attachments?}` → `{ok}`: a message to the idea's planning agent; attachments from `POST /ideas/uploads`. */
  r.post('/ideas/:id/messages', async (req, res) => {
    const clientId = clientIdOf(req.body);
    const scope = `idea:${req.params.id}`;
    try {
      const raw = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      const paths = attachmentPaths(IDEAS_UPLOAD_KEY, req.body?.attachments);
      const text = withAttachments(raw, paths);
      if (!text) return void res.status(400).json({ error: 'text is required' });
      // Retry of a message that did go through: answer as sent, don't send it twice (http/client-ids.ts).
      if (!claimClientId(scope, clientId)) return void res.json({ ok: true, duplicate: true });
      // A quick reply to one of this idea's cards answers the card (the reply format the apps send for a choice).
      const answered = await pipeline.replyToCard(String(req.params.id), raw);
      if (answered) return void res.json({ ok: true, answered });
      const pane = agentPane(req, res);
      if (!pane) return void releaseClientId(scope, clientId);
      await promptPane(pane, text);
      res.json({ ok: true });
    } catch (err) {
      releaseClientId(scope, clientId);
      fail(res, err);
    }
  });

  /** The open idea cards ("Needs you" for ideas, which belong to no Workspace): `AttentionItem[]`, each with `ideaId`. */
  r.get('/attention/ideas', (_req, res) => {
    res.json(pipeline.list());
  });

  /** `{item, choice, note?}` → `IdeaAnswerResult`: your answer on an idea card (pipeline.ts `answer`). */
  r.post('/ideas/:id/answer', async (req, res) => {
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      if (!ideasHome.get(String(req.params.id))) return void res.status(404).json({ error: 'No such idea' });
      res.json(await pipeline.answer(String(req.params.id), b.item, b.choice, b.note));
    } catch (err) {
      fail(res, err);
    }
  });

  /** Start the idea's first item that isn't done → `IdeaAnswerResult` (the brand item opens its go-ahead card). */
  r.post('/ideas/:id/pipeline', async (req, res) => {
    try {
      if (!ideasHome.get(String(req.params.id))) return void res.status(404).json({ error: 'No such idea' });
      if (getIdeaNote(String(req.params.id))) return void res.status(409).json({ error: 'This is a note: start its checklist with POST /api/ideas/:id/start' });
      res.json(await pipeline.startNext(String(req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** Where graduating would move the idea, and whether it can now (the confirm sheet). */
  r.get('/ideas/:id/graduate', (req, res) => {
    try {
      res.json(previewGraduation(graduation, String(req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** Graduate a finished idea (every checklist item done) to a Workspace → `GraduateIdeaResult` (409 when an item is open or it already graduated). */
  r.post('/ideas/:id/graduate', async (req, res) => {
    try {
      res.json(await graduateIdea(graduation, String(req.params.id)));
    } catch (err) {
      fail(res, err);
    }
  });

  /** `{name}` → `RenameIdeaResult`: the idea's display name everywhere; its folder and id stay (rename.ts). */
  r.post('/ideas/:id/rename', async (req, res) => {
    try {
      res.json(await renameIdea(renaming, String(req.params.id), req.body));
    } catch (err) {
      fail(res, err);
    }
  });

  /** → `IdeaNameSuggestion`: a name from the idea's description (AI, else its first words). Nothing is saved. */
  r.post('/ideas/:id/suggest-name', async (req, res) => {
    try {
      res.json(await suggestIdeaName(String(req.params.id), opts.namer));
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * `{archived: true}` → `Idea`: archive it (hidden from the list; its idle agents stop, busy ones keep running; its
   * folder and files stay exactly as they are). `{archived: false}`: bring it back for at least another 5 days.
   */
  r.post('/ideas/:id/archive', async (req, res) => {
    try {
      const archived = (req.body ?? {}).archived;
      if (typeof archived !== 'boolean') return void res.status(400).json({ error: 'archived must be true or false' });
      const id = String(req.params.id);
      res.json(archived ? (await archiver.archive(id, 'manual')).idea : archiver.unarchive(id));
    } catch (err) {
      fail(res, err);
    }
  });

  /** `start_idea_from_description` from an agent in a herdr pane: any agent Shephrd knows may start one. */
  r.post('/mcp/ideas', async (req, res) => {
    try {
      const pane = req.headers['x-shephrd-pane'];
      resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
      const out = await newIdea(fleet, req.body);
      res.json({ id: out.idea.id, name: out.idea.name, root: out.idea.root, agentPaneId: out.idea.agentPaneId ?? null, agentError: out.agentError ?? null });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
