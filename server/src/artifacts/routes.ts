import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import type { Artifact, PublishArtifactResult, ServerEvent } from '@shephrd/shared';
import { cloudPullDir } from '../cloud/pull.ts';
import { config } from '../config.ts';
import type { Fleet } from '../fleet.ts';
import { ScopeError, resolveCaller, type Caller } from '../hierarchy/scope.ts';
import { ArtifactError, artifactFile, compactArtifact, getArtifact, listArtifacts, publishArtifact, readArtifact, readPublish, type Publisher } from './store.ts';

/**
 * HTML artifacts over HTTP (docs/API.md "Artifacts"):
 *
 * - `GET /artifacts?workspace=<id>[&orchestrator=<tab>]`: the list, newest first (app and paired phone).
 * - `GET /artifacts/:id/` and `GET /artifacts/:id/<file>`: the page and its files, under `ARTIFACT_CSP` (app and phone).
 *   `/artifacts/:id` without the slash redirects, so relative URLs inside the page resolve under the artifact.
 * - `POST /mcp/artifacts` (`publish_artifact`) and `GET /mcp/artifacts` (`list_artifacts`), for agents in herdr panes,
 *   scoped by `X-Shephrd-Pane` like every MCP route.
 *
 * The page is someone else's code running next to an API that can drive agents, so it is served sandboxed: an opaque
 * origin (no cookies, no storage shared with anything), no network at all except `data:`/`blob:` and its own files, no
 * forms, no framing. A `fetch('/api/state')` from the page is blocked by `connect-src 'none'`, and even if it weren't, the
 * opaque origin sends `Origin: null`, which `http/guard.ts` refuses.
 */

/** The `publish_artifact` description, the same for the plugin's tool and the headless Workspace agent's. */
export const ARTIFACT_TOOL_HELP =
  'Publish a self-contained HTML page (or Markdown, rendered to HTML) that the user opens in the Shephrd app\'s in-app browser on the Mac and iPhone: a rich report, a visual plan, a comparison, a mockup, a dashboard. ' +
  'It must render with no network: inline the CSS, JS and images (data: URIs), or publish a folder with an index.html and its files. External fetches, CDNs, web fonts and forms are blocked. ' +
  'Give `path` (an .html/.htm/.md file or a folder, inside your checkout) or `content`. Shephrd copies it, so it outlives your worktree. ' +
  'Returns its id (art-…): write the id in your reply and the app shows a chip that opens it. Republish with `id` to update it. ' +
  'Pass `suggestedActions` too: the viewer shows them as quick-action buttons.';

/** The `suggestedActions` description, for the plugin's tools and the headless Workspace agent's. */
export const ARTIFACT_ACTIONS_HELP =
  'Quick-action buttons for the viewer\'s bar: 2–4 `{label, prompt}` specific to this artifact, the next steps its reader would most likely want. ' +
  'label: 2–5 words, imperative, ≤ 40 characters ("Ask to split T3", "Turn this into tickets", "Try a dark variant"). prompt: what you are asked to do when the user taps it, in their voice, naming the specific item (≤ 600 characters). ' +
  'Tapping one sends its prompt to you (or the Workspace agent once your Session is gone), citing the artifact. For a plan, skip plain approve / request changes: its card already has them. Omit this and Shephrd suggests some itself.';

/** The policy every artifact response carries. `'self'` is the artifact's own files (the app viewers serve each artifact
 * from its own `shephrd-artifact://<id>/` origin, so there `'self'` is only that artifact). */
export const ARTIFACT_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals',
].join('; ');

/** The same policy for a `<meta>` tag (no `sandbox` or `frame-ancestors`: browsers ignore those there). Injected into
 * every HTML page as well, so a viewer that doesn't apply response headers to its own scheme still enforces it. */
export const ARTIFACT_META_CSP = ARTIFACT_CSP.split('; ')
  .filter((d) => !d.startsWith('sandbox') && !d.startsWith('frame-ancestors'))
  .join('; ');

export const ARTIFACT_HEADERS: Record<string, string> = {
  'Content-Security-Policy': ARTIFACT_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), payment=()',
  'Cache-Control': 'no-cache',
};

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

/** Put the meta CSP first in `<head>` (or at the very top when there is none), before any script can run. */
export function withMetaCsp(html: string): string {
  const tag = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_META_CSP}">`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + tag + html.slice(doctype[0].length);
  return tag + html;
}

function fail(res: Response, err: unknown) {
  if (err instanceof ArtifactError || err instanceof ScopeError) return void res.status(err.status).json({ error: err.message });
  res.status(500).json({ error: (err as Error).message });
}

/** The system temp dirs (`SHEPHRD_ARTIFACT_TMP_ROOTS`, comma-separated, overrides; empty turns them off). */
export const tempRoots = (): string[] =>
  process.env.SHEPHRD_ARTIFACT_TMP_ROOTS !== undefined ? process.env.SHEPHRD_ARTIFACT_TMP_ROOTS.split(',').filter(Boolean) : [os.tmpdir(), '/tmp'];

/** The directories a caller may publish from: its pane's working directory (from herdr, not the request), its Session's
 * checkout, the Workspace root, and the system temp dir (agents keep scratch files there). A cloud Session's mirror pane
 * also gets `cloudPullDir`, where its box's pages are staged. */
export function publishRoots(fleet: Pick<Fleet, 'herdrAgent'>, c: Caller): string[] {
  const roots = [fleet.herdrAgent(c.paneId)?.cwd, c.orchestrator.session?.path, c.workspace.root, ...tempRoots()];
  // A cloud Session's page is pulled from its box into this staging folder first (cloud/pull.ts, #189).
  if (c.orchestrator.session?.cloud) roots.push(cloudPullDir(config.dataDir));
  return [...new Set(roots.filter((r): r is string => !!r && path.isAbsolute(r) && r !== '/'))];
}

export function publisherFor(fleet: Pick<Fleet, 'herdrAgent'>, c: Caller): Publisher {
  const wsAgent = c.level === 'workspace';
  return {
    workspaceId: c.workspace.id,
    orchestratorId: wsAgent ? null : c.orchestrator.id,
    ownerName: wsAgent ? 'Workspace agent' : c.orchestrator.name,
    isWorkspaceAgent: wsAgent,
    roots: publishRoots(fleet, c),
  };
}

/** Publish for anyone (the plugin route and the headless Workspace agent's in-process tool) and announce it. */
export function publishAndAnnounce(fleet: Pick<Fleet, 'emit'>, body: unknown, pub: Publisher): PublishArtifactResult {
  const out = publishArtifact(readPublish(body), pub);
  const ev: ServerEvent = { type: 'artifact', artifact: out.artifact };
  fleet.emit('event', ev);
  return out;
}

/** What an agent is told after a publish. */
export function publishReply(out: PublishArtifactResult) {
  return {
    ...compactArtifact(out.artifact),
    replaced: out.replaced,
    note: `Published. Write ${out.artifact.id} in your reply and the app shows it as a chip that opens it in the viewer. Republish with id=${out.artifact.id} to update it.`,
  };
}

export function artifactRouter(fleet: Fleet) {
  const r = express.Router();

  // ---- App + phone ------------------------------------------------------------------------

  r.get('/artifacts', (req, res) => {
    const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : '';
    if (!workspace) return void res.status(400).json({ error: 'workspace is required (?workspace=<id>)' });
    if (!fleet.state.workspaces.some((w) => w.id === workspace)) return void res.status(404).json({ error: 'Workspace not found' });
    const orchestrator = typeof req.query.orchestrator === 'string' ? req.query.orchestrator : undefined;
    res.json(listArtifacts(workspace, { orchestratorId: orchestrator }));
  });

  r.get('/artifacts/:id{/*file}', (req: Request, res: Response) => {
    const a: Artifact | null = getArtifact(String(req.params.id));
    if (!a) return void res.status(404).json({ error: 'no such artifact' });
    const file = (req.params as { file?: string[] }).file;
    // `/artifacts/<id>` → `/artifacts/<id>/`, so `<img src="chart.png">` resolves under the artifact.
    if (!file && !req.path.endsWith('/')) return void res.redirect(301, `${a.id}/`);
    const full = artifactFile(a, (file ?? []).join('/'));
    if (!full) return void res.status(404).set(ARTIFACT_HEADERS).type('text/plain').send('Not found');
    const type = TYPES[path.extname(full).toLowerCase()] ?? 'application/octet-stream';
    res.status(200).set(ARTIFACT_HEADERS).set('Content-Type', type);
    if (type.startsWith('text/html')) return void res.send(withMetaCsp(fs.readFileSync(full, 'utf8')));
    res.send(fs.readFileSync(full));
  });

  // ---- Agents (the shephrd plugin) --------------------------------------------------------

  const caller = (req: Request) => {
    const pane = req.headers['x-shephrd-pane'];
    return resolveCaller(fleet, typeof pane === 'string' ? pane : undefined);
  };

  r.post('/mcp/artifacts', (req, res) => {
    try {
      const c = caller(req);
      res.json(publishReply(publishAndAnnounce(fleet, req.body, publisherFor(fleet, c))));
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * The Workspace agent sees its Workspace's artifacts; anyone else its own Project's, or the whole Workspace's with
   * `?scope=workspace` (a plan the Workspace agent published is in the same Workspace but not their Project).
   */
  r.get('/mcp/artifacts', (req, res) => {
    try {
      const c = caller(req);
      const wide = c.level === 'workspace' || req.query.scope === 'workspace';
      const list = listArtifacts(c.workspace.id, { orchestratorId: wide ? undefined : c.orchestrator.id, limit: 50 });
      res.json(list.map(compactArtifact));
    } catch (err) {
      fail(res, err);
    }
  });

  /**
   * `read_artifact`: one artifact's content as text (`{...compact, file, text, truncated}`), for an agent that can't open
   * the page: a cloud Session's box reads a plan this way. Only artifacts of the caller's own Workspace (404 otherwise,
   * so another Workspace's ids are not confirmed). `?file=` names another text file inside it.
   */
  r.get('/mcp/artifacts/:id', (req, res) => {
    try {
      const c = caller(req);
      const a = getArtifact(String(req.params.id));
      if (!a || a.workspaceId !== c.workspace.id) return void res.status(404).json({ error: 'no such artifact in this Workspace' });
      const file = typeof req.query.file === 'string' ? req.query.file : undefined;
      const out = readArtifact(a, file);
      if (!out) return void res.status(404).json({ error: file ? `${file} is not a text file of this artifact` : 'this artifact has no readable page' });
      res.json({ ...compactArtifact(a), ...out });
    } catch (err) {
      fail(res, err);
    }
  });

  return r;
}
