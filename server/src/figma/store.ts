import type { FigmaFile } from '@shephrd/shared';
import { db, parseJson } from '../store/db.ts';

/**
 * Linked Figma files, per Workspace (table `figma_files`: the row's JSON is the `FigmaFile`). A file's pages become canvases
 * (`canvases.json` has their `source`); this table holds what the Files grid and the file panel list: names, owner, version,
 * the page list and the component list, all cached from the last fetch. Another Workspace's key is simply absent.
 */

db.exec(`
  CREATE TABLE IF NOT EXISTS figma_files (
    workspace_id TEXT NOT NULL,
    file_key TEXT NOT NULL,
    last_opened_at INTEGER NOT NULL,
    json TEXT NOT NULL,
    PRIMARY KEY (workspace_id, file_key)
  );
`);

export function getFigmaFile(workspaceId: string, key: string): FigmaFile | null {
  const row = db.prepare('SELECT json FROM figma_files WHERE workspace_id = ? AND file_key = ?').get(workspaceId, key) as { json: string } | undefined;
  return row ? parseJson<FigmaFile>(row.json) : null;
}

/** Most recently opened first (the Recent list). */
export function listFigmaFiles(workspaceId: string, limit = 200): FigmaFile[] {
  const rows = db.prepare('SELECT json FROM figma_files WHERE workspace_id = ? ORDER BY last_opened_at DESC LIMIT ?').all(workspaceId, limit) as { json: string }[];
  return rows.map((r) => parseJson<FigmaFile>(r.json));
}

export function putFigmaFile(file: FigmaFile): FigmaFile {
  db.prepare(
    `INSERT INTO figma_files (workspace_id, file_key, last_opened_at, json) VALUES (?, ?, ?, ?)
     ON CONFLICT (workspace_id, file_key) DO UPDATE SET last_opened_at = excluded.last_opened_at, json = excluded.json`,
  ).run(file.workspaceId, file.key, file.lastOpenedAt, JSON.stringify(file));
  return file;
}

/** Opening a file moves it to the top of Recent. */
export function touchFigmaFile(workspaceId: string, key: string, now = Date.now()): FigmaFile | null {
  const f = getFigmaFile(workspaceId, key);
  return f ? putFigmaFile({ ...f, lastOpenedAt: now }) : null;
}
