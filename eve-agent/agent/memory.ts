import path from 'node:path';
import os from 'node:os';
import { defineMemory } from 'eve/memory';
import { byPrincipal } from 'eve/memory/scope';
import { fileMemory } from 'eve/memory/file';
import { diskMemory } from './lib/disk-memory.ts';
import { env } from './lib/shephrd.ts';

/**
 * eve's file memory: one short, model-maintained document per Workspace (the session's principal is its Workspace,
 * channels/eve.ts), saved on disk under `SHEPHRD_EVE_MEMORY_DIR` (default `~/.shephrd/eve/memory`). It survives
 * restarts. This is the agent's own scratch of stable facts; shephrd's ledger, plans and playbook still arrive in
 * every turn's `<shephrd-context>`.
 */
export default defineMemory({
  description: 'Stable facts about this Workspace and how its owner wants it run: preferences, conventions, standing decisions. Not task progress.',
  provider: fileMemory({ backend: diskMemory(env('SHEPHRD_EVE_MEMORY_DIR') ?? path.join(os.homedir(), '.shephrd', 'eve', 'memory')) }),
  scope: byPrincipal,
});
