import { appendFileSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * The box side of the cloud return channel, for a cloud Session's box (`SHEPHRD_CLOUD=1`), where there is no Shephrd to
 * call. A tool call appends `{id, v, ts, kind: 'call', tool, args}` to `~/.shephrd/outbox.jsonl`; the Mac's bridge
 * (server/src/cloud/bridge.ts) reads it over exec, runs the tool's one fixed route (server/src/cloud/calls.ts) and writes
 * the reply `{id, v, ok, status, result | error}` to `~/.shephrd/inbox/<id>.json`, which this waits for.
 *
 * Plain .mjs with no dependencies and nothing that runs on import, so the MCP server and the hooks can both import it.
 */

/** Mirrors `OUTBOX_PROTOCOL_VERSION` in packages/shared/src/cloud.ts (this can't import TypeScript); a server test checks they match. */
export const OUTBOX_PROTOCOL_VERSION = 1;

export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
export const INBOX_POLL_MS = 250;

const dir = (home) => `${home ?? homedir()}/.shephrd`;

/** `<ms>-<random>`: unique per line, and a safe file name (the bridge refuses any other shape). */
export const newCallId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** Append one `{id, v, ts, kind, body}` line to the outbox (hook events); returns its id. */
export function appendOutbox(kind, body, { home } = {}) {
  mkdirSync(dir(home), { recursive: true });
  const entry = { id: newCallId(), v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind, body };
  appendFileSync(`${dir(home)}/outbox.jsonl`, `${JSON.stringify(entry)}\n`);
  return entry.id;
}

/**
 * Call a Shephrd tool from a box: write the call, then wait for its reply in the inbox (every `pollMs`), read it,
 * delete it, and return it as `{ok, status, result | error}`. If no reply comes within `timeoutMs`, returns
 * `{pending: true, id, note}` instead of throwing: Shephrd may still run it later (the Mac was asleep, the box was
 * paused), and a late answer can be picked up by its id.
 */
export async function cloudCall(tool, args, { timeoutMs = DEFAULT_CALL_TIMEOUT_MS, pollMs = INBOX_POLL_MS, home, pendingNote } = {}) {
  const base = dir(home);
  mkdirSync(`${base}/inbox`, { recursive: true });
  const id = newCallId();
  const line = { id, v: OUTBOX_PROTOCOL_VERSION, ts: Date.now(), kind: 'call', tool, args: args ?? {} };
  appendFileSync(`${base}/outbox.jsonl`, `${JSON.stringify(line)}\n`);
  const file = `${base}/inbox/${id}.json`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reply = takeReply(file);
    if (reply) return reply;
    if (Date.now() >= deadline) {
      return {
        pending: true,
        id,
        note: pendingNote ?? `Shephrd hasn't answered ${tool} yet (it reads this box every few seconds while the Mac is awake). Carry on; don't repeat the call.`,
      };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/** Read and delete a reply file; null while it isn't there (the bridge renames it into place whole). */
export function takeReply(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    unlinkSync(file);
  } catch {}
  try {
    const r = JSON.parse(text);
    return r && typeof r === 'object' ? r : { ok: false, status: 502, error: 'Shephrd wrote an unreadable reply' };
  } catch {
    return { ok: false, status: 502, error: 'Shephrd wrote an unreadable reply' };
  }
}
