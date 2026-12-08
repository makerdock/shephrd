import path from 'node:path';
import os from 'node:os';
import { defineMemory } from 'eve/memory';
import { byPrincipal } from 'eve/memory/scope';
import { fileMemory } from 'eve/memory/file';
import { diskMemory } from './lib/disk-memory.ts';
import { httpSend, serverMemory } from './lib/server-memory.ts';
import { apiBase, env } from './lib/shephrd.ts';

const disk = () => diskMemory(env('SHEPHRD_EVE_MEMORY_DIR') ?? path.join(os.homedir(), '.shephrd', 'eve', 'memory'));

function memoryBackend() {
  const secret = env('SHEPHRD_EVE_SECRET');
  return secret ? serverMemory(httpSend(apiBase(), secret), disk()) : disk();
}

/**
 * eve's file memory: one short, model-maintained document per Workspace (the session's principal is its Workspace,
 * channels/eve.ts), kept by the shephrd server (its database, `/api/eve/memory`), so it is the same from any machine
 * eve runs on. When the server can't be reached, or there is no run secret (`eve dev`), it falls back to disk under
 * `SHEPHRD_EVE_MEMORY_DIR` (default `~/.shephrd/eve/memory`). This is the agent's own scratch of stable facts; shephrd's ledger, plans and playbook still arrive in
 * every turn's `<shephrd-context>`.
 */
export default defineMemory({
  description: 'Stable facts about this Workspace and how its owner wants it run: preferences, conventions, standing decisions. Not task progress.',
  provider: fileMemory({ backend: memoryBackend() }),
  scope: byPrincipal,
});
