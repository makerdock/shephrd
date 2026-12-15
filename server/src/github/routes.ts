import express, { type Response } from 'express';
import type { GithubOwners, GithubRepo, GithubRepoPage, GithubRepoWorkspace } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { projectsDirSetting, resolveProjectsDir } from '../ideas/graduate.ts';
import { which } from '../pa/acpx.ts';
import { RootError } from '../workspaces/open.ts';
import { findOpenOrigin } from '../workspaces/repo-identity.ts';
import { Clones, originOf, type CloneDeps } from './clone.ts';
import { Gh, GithubError, matches, parseFullName } from './gh.ts';

/**
 * `/api/github/*` (docs/API.md "GitHub"): owners, repos and "add from GitHub". Mounted by `http/routes.ts`, so it sits
 * behind `guard.ts` on localhost like every other route, and on the phone's LAN allowlist (lan/app.ts): cloning takes only
 * an `owner/repo` this login lists, never a URL or path. Signing in is not here.
 */

/** What the routes need from the Fleet: the Workspaces open now, the reopenable ones, and opening one. */
export interface GithubHost {
  open: () => { id: string; root: string | null }[];
  known: () => { root: string }[];
  /** Opens a Workspace on `root` (or finds the one open there) → its id. */
  openWorkspace: (root: string, opts?: { allowDuplicateRepo?: boolean }) => Promise<string>;
  /** The open Workspace that has `owner/repo`, also one on a subfolder of its clone. */
  openRepo?: CloneDeps['openRepo'];
  /** The code folder's real path (made when missing). */
  codeDir: () => string;
  /** The code folder as configured, without making it (what `GET /github/owners` shows). */
  codeDirSetting: () => string;
}

/** The Fleet as the routes use it. */
export function fleetHost(fleet: Fleet): GithubHost {
  return {
    open: () => fleet.state.workspaces.map((ws) => ({ id: ws.id, root: ws.root })),
    known: () => fleet.knownWorkspaces(),
    openWorkspace: async (root, opts) => {
      try {
        return (await fleet.openWorkspace(root, opts)).workspaceId;
      } catch (err) {
        // Already open: the Workspace there is the answer. One on another folder (`code`) is not: it isn't on `root`.
        if (err instanceof RootError && err.status === 409 && err.workspaceId && !err.code) return err.workspaceId;
        throw err;
      }
    },
    openRepo: async (fullName) => {
      const ws = (await findOpenOrigin(`https://github.com/${fullName}`, fleet.state.workspaces))?.workspace;
      return ws?.root ? { workspaceId: ws.id, root: ws.root } : null;
    },
    codeDir: () => resolveProjectsDir(projectsDirSetting()),
    codeDirSetting: () => projectsDirSetting(),
  };
}

export interface GithubServices {
  gh?: Gh;
  /** `owner/repo` (lower case) of a root's GitHub origin. */
  remote?: (root: string) => Promise<string | null>;
  cloneDeps?: Partial<CloneDeps>;
}

const PER_PAGE = 30;
/** How long a root's origin is remembered, so paging and typing in the search don't run git per root each time. */
const ORIGIN_MS = 60_000;

function fail(res: Response, err: unknown) {
  if (err instanceof GithubError) return void res.status(err.status).json({ error: err.message });
  console.error('[github]', (err as Error)?.message);
  res.status(500).json({ error: 'Something went wrong talking to GitHub. Try again in a moment.' });
}

export function githubRouter(host: GithubHost, services: GithubServices = {}) {
  const r = express.Router();
  const gh = services.gh ?? new Gh();
  const origins = new Map<string, { at: number; repo: string | null }>();
  const remote = services.remote ?? originOf;
  const clones = new Clones({
    codeDir: host.codeDir,
    open: host.openWorkspace,
    openRepo: host.openRepo,
    url: (fullName) => gh.cloneUrl(fullName),
    gh: () => which('gh'),
    log: (l) => console.log(l),
    onSettled: (job) => {
      if (job.state === 'done') origins.delete(job.dest);
    },
    ...services.cloneDeps,
  });

  async function origin(root: string): Promise<string | null> {
    const hit = origins.get(root);
    if (hit && Date.now() - hit.at < ORIGIN_MS) return hit.repo;
    const repo = await remote(root).catch(() => null);
    origins.set(root, { at: Date.now(), repo });
    return repo;
  }

  /** `owner/repo` → its Workspace here, from the open and reopenable roots' origins. */
  async function workspacesByRepo(): Promise<Map<string, GithubRepoWorkspace>> {
    const out = new Map<string, GithubRepoWorkspace>();
    const known = await Promise.all(host.known().map(async (k) => ({ ...k, repo: await origin(k.root) })));
    for (const k of known) if (k.repo) out.set(k.repo, { state: 'known', workspaceId: null, root: k.root });
    // Open ones win over reopenable ones for the same repo.
    const open = await Promise.all(host.open().map(async (ws) => ({ ...ws, repo: ws.root ? await origin(ws.root) : null })));
    for (const ws of open) if (ws.root && ws.repo) out.set(ws.repo, { state: 'open', workspaceId: ws.id, root: ws.root });
    return out;
  }

  r.get('/github/owners', async (_req, res) => {
    try {
      const body: GithubOwners = { ...(await gh.owners()), codeDir: host.codeDirSetting() };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/github/owners/:owner/repos', async (req, res) => {
    try {
      const owner = String(req.params.owner);
      const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 100) : '';
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const perPage = Math.min(100, Math.max(1, Math.floor(Number(req.query.perPage) || PER_PAGE)));
      const all = await gh.repos(owner);
      const hits = all.repos.filter((repo) => matches(repo, query));
      const byRepo = await workspacesByRepo();
      const repos: GithubRepo[] = hits.slice((page - 1) * perPage, page * perPage).map((repo) => ({ ...repo, workspace: byRepo.get(repo.fullName.toLowerCase()) ?? null }));
      const body: GithubRepoPage = { owner, query, page, perPage, total: hits.length, hasMore: page * perPage < hits.length, truncated: all.truncated, repos };
      res.json(body);
    } catch (err) {
      fail(res, err);
    }
  });

  r.post('/github/clone', async (req, res) => {
    try {
      // Only a repo this login lists (you or one of your orgs): the phone's LAN allowlist leans on this, so a paired
      // device can't make the server clone an arbitrary repo, URL or path. The name is re-spelled as GitHub lists it.
      // The by-URL form (`POST /workspaces`) keeps the same line another way: it hands the gh login to the Mac and
      // full-scope devices only, so a phone-scope device's URL clone is anonymous (workspaces/open.ts `ghForCaller`).
      const parsed = parseFullName(req.body?.fullName);
      if (!parsed) throw new GithubError(400, 'That isn’t a GitHub repo name.');
      const mine = (await gh.owners()).owners.find((o) => o.login.toLowerCase() === parsed.owner.toLowerCase());
      const listed = mine && (await gh.repos(mine.login)).repos.find((x) => x.fullName.toLowerCase() === `${parsed.owner}/${parsed.name}`.toLowerCase());
      if (!listed) throw new GithubError(403, 'That repo isn’t in your GitHub account’s list. Add it by URL instead.');
      res.status(202).json(clones.start(listed.fullName));
    } catch (err) {
      fail(res, err);
    }
  });

  r.get('/github/clone/:id', (req, res) => {
    const job = clones.get(String(req.params.id));
    if (!job) return void res.status(404).json({ error: 'That clone isn’t running any more.' });
    res.json(job);
  });

  return r;
}
