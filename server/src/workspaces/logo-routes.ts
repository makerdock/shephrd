import path from 'node:path';
import express from 'express';

/** What the logo routes need from `Fleet`, so tests can stand one in. */
export interface LogoSource {
  workspaceLogo(id: string, original?: boolean): { file: string; type: string } | null;
  refetchLogo(id: string): boolean | null;
}

/**
 * `GET /workspaces/:id/logo` and `POST /workspaces/:id/logo/refetch` (`logos.ts`), mounted on the API router behind
 * `guard.ts` like every other route. The GET is also on the phone's LAN allowlist (token-gated); the refetch is not.
 */
export function logoRouter(fleet: LogoSource) {
  const r = express.Router();

  /**
   * The 256 px PNG, or with `?original=1` the file as found in the repo. A repo's SVG is untrusted, so it is served
   * sandboxed: opened directly, it can't run script on this origin.
   */
  r.get('/workspaces/:id/logo', (req, res) => {
    const logo = fleet.workspaceLogo(req.params.id, req.query.original === '1');
    if (!logo) return void res.status(404).json({ error: 'no logo' });
    res.set({
      'Content-Type': logo.type,
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      // The URL carries `?v=<foundAt>`, so a refetched logo is a new URL.
      'Cache-Control': 'private, max-age=31536000, immutable',
    });
    // Relative to its folder: `send` refuses an absolute path with a dot folder in it (`~/.shephrd`).
    res.sendFile(path.basename(logo.file), { root: path.dirname(logo.file) });
  });

  /** "Refetch logo": run the Workspace's logo run again, whatever it found before. 202; the result arrives with `state`. */
  r.post('/workspaces/:id/logo/refetch', (req, res) => {
    const ok = fleet.refetchLogo(req.params.id);
    if (ok === null) return void res.status(404).json({ error: 'workspace not found' });
    if (!ok) return void res.status(400).json({ error: 'this Workspace has no repo folder to read' });
    res.status(202).json({ ok: true });
  });

  return r;
}
