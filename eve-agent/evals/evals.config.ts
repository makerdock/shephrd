import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { defineEvalConfig } from 'eve/evals';
import { startEvalHost } from '../../server/src/eve/eval-host.ts';
import { CASES } from './fixtures.ts';

/**
 * Before eve starts its dev server (so the server inherits this env): a stand-in for the shephrd server that serves the
 * real system prompt and tool catalog with fixed tool results (server/src/eve/eval-host.ts, fixtures.ts), a throwaway
 * secret the eval client and the agent's channel share, and scratch dirs. Nothing here touches ~/.shephrd or port 4848.
 * The model comes from the usual `SHEPHRD_EVE_BASE_URL` / `SHEPHRD_EVE_MODEL` / `SHEPHRD_EVE_API_KEY`.
 */
export default defineEvalConfig({
  async setup() {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'shephrd-eve-eval-'));
    process.env.SHEPHRD_DATA_DIR = path.join(scratch, 'data');
    process.env.SHEPHRD_EVE_MEMORY_DIR = path.join(scratch, 'memory');
    process.env.SHEPHRD_EVE_SECRET = randomBytes(24).toString('hex');
    const cwd = path.join(scratch, 'workspace');
    fs.mkdirSync(cwd);
    const host = await startEvalHost(CASES, process.env.SHEPHRD_EVE_SECRET, cwd);
    process.env.SHEPHRD_PORT = String(host.port);
    return { host, scratch };
  },
  async teardown(context) {
    await context?.host.close();
    if (context) fs.rmSync(context.scratch, { recursive: true, force: true });
  },
  // The eve channel (agent/channels/eve.ts) accepts only this bearer, plus X-Shephrd-Workspace, sent per session (lib.ts).
  targetAuth: () => ({ bearer: () => process.env.SHEPHRD_EVE_SECRET ?? '' }),
  timeoutMs: 180_000,
  maxConcurrency: 3,
});
