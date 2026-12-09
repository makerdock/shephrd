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
 * channels/eve.ts), kept by the shephrd server (its database, `/api/eve/memory/:key`, keyed by eve's opaque scope key),
 * so it does not live on the machine eve runs on. Under the server (a run secret is set) the server is the only store:
 * a failing server is an error for that call, and the disk under `SHEPHRD_EVE_MEMORY_DIR` (default
 * `~/.shephrd/eve/memory`) is only read, to move a document saved there before into the server the first time its key
 * is asked for (lib/server-memory.ts). With no run secret (`eve dev`) disk is the store and the server is never asked.
 * This is the agent's own scratch of stable facts; shephrd's ledger, plans and playbook still arrive in
 * every turn's `<shephrd-context>`.
 *
 * `namespace` is left to eve's default, which for a self-hosted app hashes the app root's path into the scope key: the
 * same key as the disk files already have (so they migrate), and the same on any machine where `eve-agent/` sits at
 * the same path. A checkout at another path gets other keys.
 */
export default defineMemory({
  description: 'Stable facts about this Workspace and how its owner wants it run: preferences, conventions, standing decisions. Not task progress.',
  provider: fileMemory({ backend: memoryBackend() }),
  scope: byPrincipal,
});
