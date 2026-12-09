import express from 'express';
import type { WorkspaceArtifacts } from '@shephrd/shared';
import { artifactFile, getArtifact, listArtifacts } from '../artifacts/store.ts';
import { countComments, listComments } from './comments.ts';
import type { PublicHost } from './listener.ts';

/**
 * The Mac's side of the public artifact host, at `/api/public-host` on the localhost listener only (behind
 * `http/guard.ts`: writes need `X-Shephrd: 1`). It shows the viewer password, so none of it is on the LAN allowlist.
 *
 *   GET /               PublicHostStatus
 *   PUT /               {enabled?, regeneratePassword?} → PublicHostStatus
 *   GET /comments       ?artifact=art-… → ArtifactComment[], newest first
 *
 * The Workspace's artifact list with comment counts and public links (`GET /artifacts`) is `publicHostArtifactsRouter`:
 * it shows no password, so it sits on the API router, where a full-scope LAN device reaches it and a phone does not.
 */
export function publicHostRouter(host: PublicHost) {
  const r = express.Router();
  r.use(express.json({ limit: '4kb' }));

  r.get('/', (_req, res) => {
    res.json(host.status());
  });

  r.put('/', async (req, res) => {
    const b = (req.body ?? {}) as { enabled?: unknown; regeneratePassword?: unknown };
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') return void res.status(400).json({ error: 'enabled must be a boolean' });
    if (b.regeneratePassword !== undefined && typeof b.regeneratePassword !== 'boolean') return void res.status(400).json({ error: 'regeneratePassword must be a boolean' });
    try {
      if (b.regeneratePassword) await host.regeneratePassword();
      if (typeof b.enabled === 'boolean') await host.setEnabled(b.enabled);
      res.json(host.status());
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  r.get('/comments', (req, res) => {
    const id = typeof req.query.artifact === 'string' ? req.query.artifact : '';
    if (!getArtifact(id)) return void res.status(404).json({ error: 'no such artifact' });
    res.json(listComments(id));
  });

  return r;
}

/**
 * `GET /api/public-host/artifacts?workspace=<id>` → `WorkspaceArtifacts`: the Workspace's artifacts, newest first, with
 * comment counts, missing flags and public links, for the Mac's Artifacts section. Read-only and secret-free. Mounted on the
 * API router, so the LAN allowlist decides: a full-scope device reaches it, a phone gets 404.
 */
export function publicHostArtifactsRouter(host: PublicHost) {
  const r = express.Router();
  r.get('/artifacts', (req, res) => {
    const workspace = typeof req.query.workspace === 'string' ? req.query.workspace : '';
    if (!workspace) return void res.status(400).json({ error: 'workspace is required (?workspace=<id>)' });
    const status = host.status();
    const base = status.running ? status.urls[0]?.replace(/\/+$/, '') : undefined;
    const out: WorkspaceArtifacts = {
      publicHostRunning: !!base,
      items: listArtifacts(workspace).map((artifact) => ({
        artifact,
        commentCount: countComments(artifact.id),
        missing: !artifactFile(artifact, ''),
        publicUrl: base ? `${base}/a/${artifact.id}` : null,
      })),
    };
    res.json(out);
  });

  return r;
}
