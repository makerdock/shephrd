import express, { type Request, type Response } from 'express';
import type { Artifact, ArtifactAction, ArtifactKind, ArtifactReviewResult, Orchestrator, Workspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller, type Caller } from '../hierarchy/scope.ts';
import type { WorkspaceAgents } from '../workspace-agent/agent.ts';
import { remember } from '../workspace-agent/ledger.ts';
import { sendToSession } from '../workspace-agent/sessions.ts';
import { PUBLISHABLE, readWorkingFile, repoInfo, safeRelPath } from './git.ts';
import { readContent, recordVersion, relativeToTop, review, scanCheckout, type Owner } from './registry.ts';
import { ARTIFACT_ACTIONS, ARTIFACT_KINDS, ArtifactError, artifactWorkspace, getArtifact, listArtifacts, readFilter, type ArtifactFilter } from './store.ts';

/**
 * Plan artifacts over HTTP (docs/API.md "Plan artifacts"):
 *
 * - App (and, for the GETs, approve and request-changes only, the paired phone via `LAN_ALLOWLIST`):
 *   `GET /workspaces/:id/artifacts`, `GET /artifacts/:id`, `POST /artifacts/:id/approve`,
 *   `POST /artifacts/:id/request-changes`, `POST /artifacts/:id/action` (reject, supersede, reopen, archive, unarchive).
 * - Agents (`X-Shephrd-Pane`, the shephrd plugin): `POST /mcp/artifacts` (publish_artifact), `GET /mcp/artifacts`,
 *   `GET /mcp/artifacts/:id`. Scoped like every MCP route: the Workspace agent sees its Workspace's artifacts, a
 *   Project agent and its Workers only the Project's own.
 *
 * Also runs auto-detect: every 20 s, each Session's checkout is scanned for `docs/plans/**\/*.md`.
 */

export const DETECT_EVERY_MS = Number(process.env.SHEPHRD_ARTIFACT_SCAN_MS ?? 20_000);

function fail(res: Response, err: unknown) {
  if (err instanceof ArtifactError || err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
  res.status(500).json({ error: (err as Error).message });
}

const ownerOf = (o: Orchestrator): Owner => ({ workspaceId: o.workspaceId, orchestratorId: o.id, ownerName: o.name, requestId: o.session?.requestId ?? null });

/** The live Orchestrator that owns an artifact, if it is still open in its Workspace. */
function liveOwner(fleet: Fleet, a: Artifact): Orchestrator | undefined {
  return a.orchestratorId ? fleet.state.workspaces.find((w) => w.id === a.workspaceId)?.orchestrators.find((o) => o.id === a.orchestratorId) : undefined;
}

/** The text of an artifact, read through its Workspace's repo (and the owner's checkout while it exists). */
export function contentOf(fleet: Fleet, a: Artifact) {
  const ws = fleet.state.workspaces.find((w) => w.id === a.workspaceId);
  return readContent(a, { root: ws?.root ?? null, checkout: liveOwner(fleet, a)?.session?.path ?? null });
}

/** One line per artifact, for agents. */
export function compactArtifact(a: Artifact) {
  return {
    id: a.id,
    title: a.title,
    kind: a.kind,
    status: a.status,
    owner: a.ownerName,
    session: a.orchestratorId,
    branch: a.branch,
    path: a.path,
    commit: a.commit?.slice(0, 7) ?? null,
    summary: a.summary,
    updatedAt: new Date(a.updatedAt).toISOString(),
    ...(a.archivedAt ? { archived: true } : {}),
    ...(a.supersededBy ? { supersededBy: a.supersededBy } : {}),
  };
}

/** An artifact as an agent reads it: a header, then the markdown. */
export async function readForAgent(fleet: Fleet, a: Artifact): Promise<string> {
  const c = await contentOf(fleet, a);
  const last = a.history.filter((h) => h.comment).at(-1);
  return [
    `${a.id} · ${a.kind} · ${a.status} · ${a.path}${a.branch ? ` on ${a.branch}` : ''} @ ${a.commit?.slice(0, 7) ?? 'uncommitted'} (read from ${c.from})`,
    last ? `Last review comment (${last.action}): ${last.comment}` : '',
    '',
    c.markdown,
  ]
    .filter((l, i) => l || i > 1)
    .join('\n');
}

/** Scope for agents: the Workspace agent reads its whole Workspace; anyone else its own Project's artifacts. */
function agentFilter(c: Caller, f: ArtifactFilter): ArtifactFilter {
  return c.level === 'workspace' ? f : { ...f, orchestratorId: c.orchestrator.id };
}

function agentGet(c: Caller, id: string): Artifact {
  const a = getArtifact(c.workspace.id, id);
  if (!a || (c.level !== 'workspace' && a.orchestratorId !== c.orchestrator.id)) throw new ArtifactError(404, `no artifact ${id} in your scope`);
  return a;
}

export function artifactRouter(fleet: Fleet, agents: WorkspaceAgents) {
  const r = express.Router();
  const emit = (a: Artifact) => fleet.emit('event', { type: 'artifact', artifact: a });

  /** Tell the owner what the user decided: its Session if it's still open, else the Workspace agent. */
  async function deliver(a: Artifact, message: string | null): Promise<ArtifactReviewResult['delivered']> {
    if (!message) return null;
    remember({ kind: 'note', ref: a.id, workspaceId: a.workspaceId, text: `Artifact ${a.id} “${a.title}” is now ${a.status}. ${message}` });
    const o = liveOwner(fleet, a);
    if (o && o.level === 'project') {
      await sendToSession(o, message, null);
      return 'session';
    }
    agents.get(a.workspaceId).report(`${a.ownerName ? `“${a.ownerName}” is closed, so this is for you: ` : ''}${message}`);
    return 'workspace-agent';
  }

  // ---- App + phone ------------------------------------------------------------------------

  const appGet = (req: Request): Artifact => {
    const id = String(req.params.id);
    const ws = artifactWorkspace(id);
    const a = ws ? getArtifact(ws, id) : null;
    if (!a) throw new ArtifactError(404, `no artifact ${id}`);
    return a;
  };

  r.get('/workspaces/:id/artifacts', (req, res) => {
    const w: Workspace | undefined = fleet.state.workspaces.find((x) => x.id === req.params.id);
    if (!w) return void res.status(404).json({ error: 'Workspace not found' });
    res.json(listArtifacts(w.id, readFilter(req.query as Record<string, unknown>)));
  });

  r.get('/artifacts/:id', async (req, res) => {
    try {
      res.json(await contentOf(fleet, appGet(req)));
    } catch (err) {
      fail(res, err);
    }
  });

  const act = (action: ArtifactAction | 'body') => async (req: Request, res: Response) => {
    try {
      const a = appGet(req);
      const body = req.body ?? {};
      const chosen = action === 'body' ? body.action : action;
      if (!(ARTIFACT_ACTIONS as readonly string[]).includes(chosen)) throw new ArtifactError(400, `action must be one of ${ARTIFACT_ACTIONS.join(', ')}`);
      const out = review(a.workspaceId, a.id, chosen as ArtifactAction, body, 'user');
      emit(out.artifact);
      const result: ArtifactReviewResult = { artifact: out.artifact, delivered: await deliver(out.artifact, out.message) };
      res.json(result);
    } catch (err) {
      fail(res, err);
    }
  };
  r.post('/artifacts/:id/approve', act('approve'));
  r.post('/artifacts/:id/request-changes', act('request-changes'));
  r.post('/artifacts/:id/action', act('body'));

  // ---- Agents (shephrd plugin) ------------------------------------------------------------

  const caller = (req: Request) => {
    const pane = req.headers['x-shephrd-pane'];
    return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
  };

  /** publish_artifact: register (or update) a document the caller wrote. `cwd` is the agent's folder (the plugin sends it). */
  r.post('/mcp/artifacts', async (req, res) => {
    try {
      const c = caller(req);
      const body = req.body ?? {};
      if (typeof body.path !== 'string' || !body.path.trim()) throw new ArtifactError(400, 'path is required (e.g. docs/plans/share-links.md)');
      const kind = body.kind ?? 'plan';
      if (!(ARTIFACT_KINDS as readonly string[]).includes(kind)) throw new ArtifactError(400, `kind must be one of ${ARTIFACT_KINDS.join(', ')}`);
      const owner = c.orchestrator;
      const cwd = typeof body.cwd === 'string' && body.cwd ? body.cwd : owner.session?.path ?? c.workspace.root;
      if (!cwd) throw new ArtifactError(400, 'cwd is required');
      const [repo, wsRepo] = await Promise.all([repoInfo(cwd), c.workspace.root ? repoInfo(c.workspace.root) : null]);
      // Strictly this Workspace: the file must be in a checkout of the Workspace's own repository.
      if (!repo || !wsRepo || repo.commonDir !== wsRepo.commonDir) throw new ArtifactError(403, `${cwd} is not a checkout of ${c.workspace.name}'s repository`);
      const rel = relativeToTop(repo.top, cwd, body.path.trim());
      const safe = rel && safeRelPath(rel);
      if (!safe) throw new ArtifactError(400, `${body.path} is outside the checkout`);
      if (!PUBLISHABLE.test(safe)) throw new ArtifactError(400, 'publish a markdown or text file (.md, .markdown, .txt)');
      const file = await readWorkingFile(repo.top, safe, repo.branch);
      if (!file) throw new ArtifactError(404, `${safe} doesn't exist in ${repo.top}`);
      const out = recordVersion({
        ...ownerOf(owner),
        path: safe,
        branch: repo.branch,
        commit: file.commit,
        text: file.text,
        source: 'published',
        by: 'agent',
        kind: kind as ArtifactKind,
        title: typeof body.title === 'string' ? body.title : undefined,
        summary: typeof body.summary === 'string' ? body.summary : undefined,
        ready: body.ready === true,
      });
      if (out.touched) emit(out.artifact);
      res.json({
        ...compactArtifact(out.artifact),
        created: out.created,
        note: file.commit ? undefined : 'Not committed yet: commit it so the text survives this worktree, then publish again.',
      });
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/mcp/artifacts', (req, res) => {
    try {
      const c = caller(req);
      res.json(listArtifacts(c.workspace.id, agentFilter(c, readFilter(req.query as Record<string, unknown>))).map(compactArtifact));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/mcp/artifacts/:id', async (req, res) => {
    try {
      const c = caller(req);
      const a = agentGet(c, String(req.params.id));
      res.json({ ...compactArtifact(a), text: await readForAgent(fleet, a) });
    } catch (err) {
      fail(res, err);
    }
  });

  // ---- Auto-detect ------------------------------------------------------------------------

  let scanning = false;
  const scan = async () => {
    if (scanning) return;
    scanning = true;
    try {
      for (const w of fleet.state.workspaces) {
        for (const o of w.orchestrators) {
          if (o.level !== 'project' || !o.session?.path) continue;
          for (const rec of await scanCheckout(o.session.path, ownerOf(o))) emit(rec.artifact);
        }
      }
    } catch (err) {
      console.error('[artifacts] scan failed:', (err as Error).message);
    } finally {
      scanning = false;
    }
  };
  if (DETECT_EVERY_MS > 0) setInterval(() => void scan(), DETECT_EVERY_MS).unref();

  return r;
}
