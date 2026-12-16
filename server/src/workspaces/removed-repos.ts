import { db } from '../store/db.ts';

/**
 * Workspaces the user removed, by repo key (`RepoRef.key`), so a removal sticks: herdr keeps its workspace (Shephrd never
 * closes one) and would bring the Workspace back on the next snapshot. Opening the repo again clears its row.
 */

db.exec(`CREATE TABLE IF NOT EXISTS removed_repos (repo_key TEXT PRIMARY KEY, removed_at INTEGER NOT NULL);`);

export const removedRepoKeys = (): Set<string> =>
  new Set((db.prepare(`SELECT repo_key FROM removed_repos`).all() as { repo_key: string }[]).map((r) => r.repo_key));

export const removeRepo = (key: string, at = Date.now()): void => {
  db.prepare(`INSERT OR REPLACE INTO removed_repos (repo_key, removed_at) VALUES (?, ?)`).run(key, at);
};

export const restoreRepo = (key: string): boolean => Number(db.prepare(`DELETE FROM removed_repos WHERE repo_key = ?`).run(key).changes) > 0;
