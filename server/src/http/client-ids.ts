/**
 * Retry without sending twice: the apps name each chat message they send (`clientId`, a UUID made when you press send)
 * and send the same id again when you tap Retry on a message that was never confirmed. A message route asks
 * `claimClientId` first: false means a send with that id already went through, so the route answers `duplicate: true`
 * without sending it again. A send that fails gives its claim back (`releaseClientId`), so Retry then really sends.
 *
 * Taken is not delivered: the Workspace agent's Claude Code can still drop a message it was handed (its
 * `UserPromptSubmit` hook timed out while the server was stalled: "operation blocked by hook"). So that route checks a
 * repeat against its transcript first (`claimedAt`, workspace-agent/routes.ts) and sends it again when it never arrived.
 *
 * In memory, per route scope (`agent:<ws>`, `session:<tab>`, `idea:<id>`), for `TTL_MS` and at most `MAX` ids: a retry
 * comes within minutes of the send, and after a server restart the app re-reads the chat anyway.
 */

const TTL_MS = 60 * 60_000;
const MAX = 2000;

/** `scope\0clientId` → when it was claimed (ms epoch), oldest first. */
const claimed = new Map<string, number>();

/** A usable client id from a request body: a short string, else null (the send is then never deduplicated). */
export function clientIdOf(body: unknown): string | null {
  const id = (body as { clientId?: unknown } | null | undefined)?.clientId;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
}

function prune(now: number) {
  for (const [key, at] of claimed) {
    if (now - at < TTL_MS && claimed.size <= MAX) break;
    claimed.delete(key);
  }
}

/** True the first time `clientId` is sent in `scope` (and records it); false for a repeat. A null id always sends. */
export function claimClientId(scope: string, clientId: string | null, now = Date.now()): boolean {
  if (!clientId) return true;
  prune(now);
  const key = `${scope}\0${clientId}`;
  if (claimed.has(key)) return false;
  claimed.set(key, now);
  return true;
}

/** When `clientId` was last taken in `scope` (ms epoch), or null: a repeat's first send, to look for it after. */
export function claimedAt(scope: string, clientId: string | null, now = Date.now()): number | null {
  if (!clientId) return null;
  prune(now);
  return claimed.get(`${scope}\0${clientId}`) ?? null;
}

/** The send with this id failed: a retry with it must really send. */
export function releaseClientId(scope: string, clientId: string | null): void {
  if (clientId) claimed.delete(`${scope}\0${clientId}`);
}

/** Tests only. */
export function resetClientIds(): void {
  claimed.clear();
}
