import express from 'express';
import { getArtifact } from '../artifacts/store.ts';
import { listComments } from './comments.ts';
import type { PublicHost } from './listener.ts';

/**
 * The Mac's side of the public artifact host, at `/api/public-host` on the localhost listener only (behind
 * `http/guard.ts`: writes need `X-Shephrd: 1`). It shows the viewer password, so none of it is on the LAN allowlist.
 *
 *   GET /               PublicHostStatus
 *   PUT /               {enabled?, regeneratePassword?} → PublicHostStatus
 *   GET /comments       ?artifact=art-… → ArtifactComment[], newest first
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
