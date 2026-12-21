import type { FigmaPageUpdate, UpdateFigmaFileResult } from '@shephrd/shared';
import { CanvasError } from '../canvases/store.ts';
import { FigmaError } from './client.ts';
import { importPage, refreshFile, type ImportDeps } from './import.ts';
import { getFigmaFile, putFigmaFile } from './store.ts';

/**
 * Update a linked file (the Mac's Update button; docs/plans/figma-integration F3).
 *
 * 1. One cheap call: the file's meta. If Figma's `version` is the one we have and every imported page is at it, that's all
 *    (`up-to-date`, one Figma call).
 * 2. Otherwise refresh the file's facts and page list (one more call), then walk the pages that were imported, one at a time:
 *    fetch the page's JSON and re-import it only when it hashed differently (`importPage` with `onlyIfChanged`), so unchanged
 *    pages cost one `nodes` call and no downloads or canvas versions. Pages never imported are listed (`new`) but not fetched;
 *    pages Figma dropped are marked `removed` and keep their canvas.
 * 3. The user's own nodes (`props.local`) survive. (The canvas read and save inside `importPage` run in one tick, so there is no race to retry; a 409 would be reported as `conflict`.)
 * 4. A rate limit stops the walk: finished pages keep their result, the rest are `skipped`, and `retryAfterSec` says when to
 *    try again (the client already refuses calls until then). An invalid token stops it as a thrown error.
 *
 * One update per file at a time: a second request while one runs is a 409.
 */

const running = new Set<string>();

const oneLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split('\n')[0]!.slice(0, 200);

export async function updateFile(deps: ImportDeps, workspaceId: string, key: string, author = 'user'): Promise<UpdateFigmaFileResult> {
  const lock = `${workspaceId}/${key}`;
  const now = deps.now ?? Date.now;
  const file0 = getFigmaFile(workspaceId, key);
  if (!file0) throw new CanvasError(404, 'no such Figma file in this Workspace');
  if (running.has(lock)) throw new CanvasError(409, 'an update of this file is already running');
  running.add(lock);
  try {
    const metaRaw = await deps.client.fileMeta(key);
    const m = ((metaRaw as { file?: unknown } | null)?.file ?? metaRaw) as { version?: unknown; last_touched_at?: unknown } | null;
    const version = typeof m?.version === 'string' ? m.version : null;
    // Without a version in the meta, fall back to the last-touched time.
    const touched = typeof m?.last_touched_at === 'string' ? Date.parse(m.last_touched_at) : NaN;
    const same = version !== null ? version === file0.version : Number.isFinite(touched) && touched === file0.lastModified;
    const imported = file0.pages.filter((p) => p.canvasId && !p.removed);
    if (same && imported.every((p) => p.importedVersion === file0.version)) {
      const file = putFigmaFile({ ...file0, fetchedAt: now() });
      return { status: 'up-to-date', file, pages: imported.map((p) => ({ id: p.id, name: p.name, result: 'unchanged' as const, canvasId: p.canvasId })), checkedAt: now() };
    }

    let file = await refreshFile(deps, workspaceId, key, metaRaw);
    const pages: FigmaPageUpdate[] = [];
    let retryAfterSec: number | undefined;
    for (const p of file.pages) {
      const base = { id: p.id, name: p.name, canvasId: p.canvasId };
      if (p.removed) {
        pages.push({ ...base, result: 'removed' });
        continue;
      }
      if (!p.canvasId) {
        pages.push({ ...base, result: 'new' });
        continue;
      }
      if (retryAfterSec !== undefined) {
        pages.push({ ...base, result: 'skipped' });
        continue;
      }
      try {
        const r = await importPage(deps, workspaceId, key, p.id, author, { onlyIfChanged: true });
        pages.push(r ? { ...base, canvasId: r.canvas.id, result: 'updated', nodeCount: r.stats.nodes } : { ...base, result: 'unchanged' });
      } catch (e) {
        if (e instanceof FigmaError && e.code === 'rate-limited') {
          retryAfterSec = e.retryAfterSec ?? 60;
          pages.push({ ...base, result: 'skipped' });
        } else if (e instanceof FigmaError && e.code === 'invalid-token') {
          throw e;
        } else if (e instanceof CanvasError && e.status === 409) {
          pages.push({ ...base, result: 'conflict' });
        } else {
          pages.push({ ...base, result: 'error', error: oneLine(e) });
        }
      }
    }
    file = getFigmaFile(workspaceId, key) ?? file;
    return { status: retryAfterSec !== undefined ? 'limited' : 'updated', file, pages, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}), checkedAt: now() };
  } finally {
    running.delete(lock);
  }
}
