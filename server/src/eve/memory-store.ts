import { randomUUID } from 'node:crypto';
import { db } from '../store/db.ts';

/**
 * The Workspace agent's eve file memory, kept in Shephrd's own database so it follows the server, not the machine eve
 * runs on: one short document per (Workspace, slot), versioned for compare-and-set (eve's `MemoryDocumentBackend`
 * contract, eve-agent/agent/lib/server-memory.ts). The Workspace is always part of the lookup; nothing reads across it.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS eve_memory (
    workspace_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    content TEXT NOT NULL,
    version TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workspace_id, slot)
  );
`);

export const MAX_MEMORY_CHARS = 64_000;
export const WORKSPACE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const SLOT_ID = /^[A-Za-z0-9_.-]{1,64}$/;

export interface MemoryDoc {
  content: string;
  version: string;
}

export class MemoryConflict extends Error {}

const select = db.prepare(`SELECT content, version FROM eve_memory WHERE workspace_id = ? AND slot = ?`);
const insert = db.prepare(`INSERT INTO eve_memory (workspace_id, slot, content, version, updated_at) VALUES (?, ?, ?, ?, ?)`);
const update = db.prepare(`UPDATE eve_memory SET content = ?, version = ?, updated_at = ? WHERE workspace_id = ? AND slot = ? AND version = ?`);
const remove = db.prepare(`DELETE FROM eve_memory WHERE workspace_id = ? AND slot = ?`);

export function readMemory(workspaceId: string, slot: string): MemoryDoc | null {
  return (select.get(workspaceId, slot) as MemoryDoc | undefined) ?? null;
}

/** Create (`expectedVersion` null) or replace on the version read; any other state throws `MemoryConflict`. */
export function writeMemory(workspaceId: string, slot: string, content: string, expectedVersion: string | null): MemoryDoc {
  const version = randomUUID();
  const now = Date.now();
  if (expectedVersion === null) {
    try {
      insert.run(workspaceId, slot, content, version, now);
    } catch {
      throw new MemoryConflict('the document already exists');
    }
  } else if (Number(update.run(content, version, now, workspaceId, slot, expectedVersion).changes) === 0) {
    throw new MemoryConflict('the document changed or is gone');
  }
  return readMemory(workspaceId, slot)!;
}

export function deleteMemory(workspaceId: string, slot: string): boolean {
  return Number(remove.run(workspaceId, slot).changes) > 0;
}
